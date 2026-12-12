// Boundary: PPT Pro dual-entry Renderer workflow tests.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PptProTemplate } from "../../local-backend/ppt-pro/contracts";
import { LocalApiError } from "../../local-backend/local-api-client";
import { PptProFeature } from "./PptProFeature";

const personal: PptProTemplate = {
  id: "personal-template-1",
  kind: "personal",
  displayName: "机构灰白",
  sourceSha256: "a".repeat(64),
  sizeBytes: 1024,
  status: "ready",
  availableRoles: ["cover", "body"],
};

const picked = (name: string, digit = "c") => ({
  id: `file-${digit.repeat(64)}`,
  name,
  sha256: digit.repeat(64),
  sizeBytes: 42,
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("PptProFeature", () => {
  it("returns from either workflow to the entry selector", async () => {
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    expect(screen.getByText("上传原稿并说明修改要求，只处理局部页面")).toBeVisible();
    expect(screen.queryByText("上传原稿并说明修改要求，只处理受影响页面"))
      .not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await screen.findByRole("heading", { name: "PPT需求定义面板" });
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.getByRole("heading", { name: "从哪里开始？" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    expect(screen.getByRole("heading", { name: "修改现有 PPT" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.getByRole("heading", { name: "从哪里开始？" })).toBeVisible();
  });

  it("stages an uploaded PPTX immediately, polls background compilation, then selects it", async () => {
    let finishPick!: (file: ReturnType<typeof picked>) => void;
    let finishImport!: (template: PptProTemplate) => void;
    const compiled = {
      ...personal,
      id: "personal-1",
      kind: "personal" as const,
      displayName: "我的华泰模板",
    };
    const compiling: PptProTemplate = {
      ...compiled,
      status: "compiling",
      availableRoles: [],
    };
    const importPending = new Promise<PptProTemplate>((resolve) => {
      finishImport = resolve;
    });
    const pickPending = new Promise<ReturnType<typeof picked>>((resolve) => {
      finishPick = resolve;
    });
    const onPickTemplate = vi.fn(() => pickPending);
    const onListTemplates = vi.fn()
      .mockResolvedValueOnce([personal])
      .mockResolvedValue([personal, compiled]);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn(() => importPending)}
        onListTemplates={onListTemplates}
        onPickTemplate={onPickTemplate}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await screen.findByRole("button", { name: "机构灰白" });
    fireEvent.click(screen.getByRole("button", { name: "上传 PPTX 模板" }));
    const receiving = await screen.findByRole("button", { name: "PPTX 模板正在接收文件" });
    expect(receiving).toBeDisabled();
    fireEvent.click(receiving);
    expect(onPickTemplate).toHaveBeenCalledOnce();

    finishPick(picked("我的华泰模板.pptx"));
    expect(await screen.findByRole("button", { name: "我的华泰模板正在上传" }))
      .toBeDisabled();
    finishImport(compiling);

    const compilingTemplate = await screen.findByRole("button", { name: /我的华泰模板解析中/u });
    expect(compilingTemplate).toBeDisabled();

    const personalTemplate = await screen.findByRole(
      "button",
      { name: "我的华泰模板" },
      { timeout: 2_500 },
    );
    expect(personalTemplate.querySelector(".ppt-pro-personal-template-mark")).toBeVisible();
    expect(personalTemplate).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("解析中…")).not.toBeInTheDocument();
    expect(screen.queryByText("解析失败，请重试")).not.toBeInTheDocument();
  });

  it("does not let the initial template snapshot erase a completed upload", async () => {
    let resolveInitialList!: (templates: PptProTemplate[]) => void;
    const initialList = new Promise<PptProTemplate[]>((resolve) => {
      resolveInitialList = resolve;
    });
    const compiling: PptProTemplate = {
      ...personal,
      id: "new-template",
      displayName: "刚上传模板",
      status: "compiling",
      availableRoles: [],
    };
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn(async () => compiling)}
        onListTemplates={vi.fn(() => initialList)}
        onPickTemplate={vi.fn(async () => picked("刚上传模板.pptx"))}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "上传 PPTX 模板" }));
    expect(await screen.findByRole("button", { name: /刚上传模板解析中/u })).toBeVisible();

    await act(async () => resolveInitialList([personal]));
    expect(screen.getByRole("button", { name: /刚上传模板解析中/u })).toBeVisible();
  });

  it("keeps polling until a background template compilation reports failure", async () => {
    const compiling: PptProTemplate = {
      ...personal,
      status: "compiling",
      availableRoles: [],
    };
    const failed: PptProTemplate = {
      ...compiling,
      status: "needsCompile",
    };
    const onListTemplates = vi.fn()
      .mockResolvedValueOnce([compiling])
      .mockResolvedValueOnce([compiling])
      .mockResolvedValue([failed]);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={onListTemplates}
        onPickTemplate={vi.fn()}
        onRecompileTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    expect(await screen.findByText("解析中…")).toBeVisible();
    expect(await screen.findByText(
      "解析失败，请重试",
      {},
      { timeout: 3_500 },
    )).toBeVisible();
    expect(onListTemplates).toHaveBeenCalledTimes(3);
    const retry = screen.getByRole("button", { name: "重新解析模板 机构灰白" });
    expect(retry).toBeVisible();
    expect(retry).toHaveClass("ppt-pro-template-recompile");
    expect(retry.parentElement).toHaveClass("ppt-pro-template-action");
  });

  it("bounds compilation polling with backoff and leaves Local Backend status authoritative", async () => {
    vi.useFakeTimers();
    const compiling: PptProTemplate = {
      ...personal,
      status: "compiling",
      availableRoles: [],
    };
    const onListTemplates = vi.fn(async () => [compiling]);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={onListTemplates}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("解析中…")).toBeVisible();

    for (const delay of [1_000, 2_000, 4_000, 8_000, ...Array(13).fill(15_000)]) {
      await act(async () => {
        vi.advanceTimersByTime(delay);
        await Promise.resolve();
      });
    }

    expect(onListTemplates).toHaveBeenCalledTimes(18);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "模板解析仍未完成，已停止自动刷新。请稍后刷新页面查看状态。",
    );
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(onListTemplates).toHaveBeenCalledTimes(18);
  });

  it("renames a ready template inline without changing its selection identity", async () => {
    const renamed = { ...personal, displayName: "投行蓝模板" };
    const onRenameTemplate = vi.fn(async () => renamed);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRenameTemplate={onRenameTemplate}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    const template = await screen.findByRole("button", { name: "机构灰白" });
    fireEvent.click(template);
    fireEvent.click(screen.getByRole("button", { name: "重命名模板 机构灰白" }));
    const input = screen.getByRole("textbox", { name: "模板名称 机构灰白" });
    fireEvent.change(input, { target: { value: "投行蓝模板" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(onRenameTemplate).toHaveBeenCalledWith(
      personal.id,
      "投行蓝模板",
    ));
    expect(await screen.findByRole("button", { name: "投行蓝模板" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the first-compilation guidance visible after templates exist", async () => {
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    expect(await screen.findByText("上传常用PPT将自动解析为PPT模板，首次解析通常在2分钟内完成"))
      .toBeVisible();
  });

  it("keeps smart design automatic by default and makes light or dark an optional toggle", async () => {
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    const surfaces = await screen.findByRole("group", { name: "正文基调（可不选）" });
    const light = within(surfaces).getByRole("button", { name: "白底" });
    const dark = within(surfaces).getByRole("button", { name: "深底" });
    expect(light).toHaveAttribute("aria-pressed", "false");
    expect(dark).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: /智能设计自动选择正文基调/u }))
      .toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/封面、章节过渡页和封底将按/u)).not.toBeInTheDocument();

    fireEvent.click(light);
    expect(light).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /智能设计白底/u })).toBeVisible();

    fireEvent.click(light);
    expect(light).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("button", { name: /智能设计自动选择正文基调/u })).toBeVisible();
  });

  it("keeps historical source-only templates disabled until explicit recompilation succeeds", async () => {
    const historical: PptProTemplate = {
      ...personal,
      id: "personal-historical",
      displayName: "历史模板",
      status: "needsCompile",
      availableRoles: [],
    };
    const compiled: PptProTemplate = {
      ...historical,
      status: "ready",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: "2026-08-11T00:00:00Z",
    };
    const onRecompileTemplate = vi.fn(async () => compiled);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [historical])}
        onPickTemplate={vi.fn()}
        onRecompileTemplate={onRecompileTemplate}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    expect(await screen.findByRole("button", { name: /历史模板解析失败，请重试/u }))
      .toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "重新解析模板 历史模板" }));

    await waitFor(() => expect(onRecompileTemplate).toHaveBeenCalledWith("personal-historical"));
    const selected = await screen.findByRole("button", { name: "历史模板" });
    expect(selected).toBeEnabled();
    expect(selected).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the draft after start failure and clears the error after retry succeeds", async () => {
    const onStartConversation = vi.fn()
      .mockRejectedValueOnce(new Error("start failed"))
      .mockResolvedValueOnce({
        thread: { id: "thread-ppt" },
        turn: { turnId: "turn-ppt" },
      });
    render(
      <PptProFeature
        available
        models={[{
          modelId: "deepseek/deepseek-flash", modelProvider: "catalyst",
          displayName: "Flash", providerId: "deepseek", providerDisplayName: "DeepSeek",
          supportedReasoningEfforts: ["high", "max"], defaultReasoningEffort: "high",
        }]}
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={onStartConversation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await screen.findByRole("button", { name: "机构灰白" });
    const composer = screen.getByLabelText("其他要求").closest("form");
    expect(composer).toContainElement(screen.getByRole("button", { name: "当前模型：多模态 flash" }));
    expect(composer).toContainElement(screen.getByRole("button", { name: "思考深度：高" }));
    fireEvent.click(screen.getByRole("button", { name: "投委会汇报材料" }));
    fireEvent.change(screen.getByLabelText("其他要求"), {
      target: { value: "保留这段已确认要求" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByLabelText("其他要求"))
      .toHaveValue("保留这段已确认要求"));

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onStartConversation).toHaveBeenCalledTimes(2));
  });

  it("shows restart guidance locally when PPT Pro is unavailable", async () => {
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn(async () => {
          throw new LocalApiError(503, {
            code: "ppt_pro_unavailable",
            message: "PPT Pro is temporarily unavailable.",
          });
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await screen.findByRole("button", { name: "机构灰白" });
    fireEvent.click(screen.getByRole("button", { name: "投委会汇报材料" }));
    fireEvent.change(screen.getByLabelText("其他要求"), {
      target: { value: "保留已填写内容" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByText("PPT Pro 暂时不可用，请重启 Cata 后重试。"))
      .toBeVisible();
    expect(screen.getByLabelText("其他要求")).toHaveValue("保留已填写内容");
  });

  it("surfaces an invalid send beside the composer and focuses the first missing field", async () => {
    const onStartConversation = vi.fn();
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={onStartConversation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await screen.findByRole("button", { name: "机构灰白" });
    fireEvent.click(screen.getByRole("button", { name: "行业与公司研究" }));
    fireEvent.click(screen.getByRole("button", { name: "自定义" }));
    fireEvent.change(screen.getByLabelText("其他要求"), {
      target: { value: "制作一份公司介绍" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByText("发送前还有 1 项需要补充")).toBeVisible();
    expect(screen.getByText(/已为你定位到对应位置/u)).toBeVisible();
    expect(screen.getByLabelText("自定义重点")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("自定义重点")).toHaveFocus();
    expect(onStartConversation).not.toHaveBeenCalled();
  });

  it("does not submit a negative exact page count", async () => {
    const onStartConversation = vi.fn();
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={onStartConversation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /从头制作 PPT/u }));
    await screen.findByRole("button", { name: "机构灰白" });
    fireEvent.click(screen.getByRole("button", { name: "行业与公司研究" }));
    fireEvent.change(screen.getByLabelText("具体页数"), { target: { value: "-1" } });
    fireEvent.change(screen.getByLabelText("其他要求"), {
      target: { value: "制作一份行业研究" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect((await screen.findAllByText(/具体页数需为 1–200 页/u)).length).toBeGreaterThan(0);
    expect(onStartConversation).not.toHaveBeenCalled();
  });

  it.each([
    ["deepseek/deepseek-flash", "high"],
    ["openai/gpt-5.6-sol", "max"],
  ] as const)("starts reviseExisting with %s / %s and optional references", async (modelId, effort) => {
    const onListTemplates = vi.fn(async () => [personal]);
    const onStartConversation = vi.fn(async () => undefined);
    render(
      <PptProFeature
        available
        models={["deepseek/deepseek-flash", "openai/gpt-5.6-sol"].map((modelId) => ({
          modelId, modelProvider: "catalyst", displayName: modelId,
          providerId: modelId.split("/")[0], providerDisplayName: "Provider",
          supportedReasoningEfforts: ["high", "max"], defaultReasoningEffort: "high",
        }))}
        onImportTemplate={vi.fn()}
        onListTemplates={onListTemplates}
        onPickSourcePptx={async () => picked("现有汇报.pptx")}
        onRemoveTemplate={vi.fn()}
        onStartConversation={onStartConversation}
      />,
    );

    expect(onListTemplates).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    const composer = screen.getByLabelText("修改要求").closest("form");
    expect(composer).toContainElement(screen.getByRole("button", { name: "当前模型：多模态 flash" }));
    expect(composer).toContainElement(screen.getByRole("button", { name: "思考深度：高" }));
    if (modelId === "openai/gpt-5.6-sol") {
      fireEvent.click(screen.getByRole("button", { name: "当前模型：多模态 flash" }));
      expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);
      fireEvent.click(screen.getByRole("menuitemradio", { name: "多模态 pro，深度推理多模态" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "当前模型：多模态 pro" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "思考深度：高" }));
      expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["高", "最高"]);
      fireEvent.click(screen.getByRole("menuitemradio", { name: "最高" }));
    }
    expect(screen.queryByText("应用场景")).not.toBeInTheDocument();
    expect(screen.getByText(/默认继承原稿设计合同/u)).toBeInTheDocument();
    expect(screen.queryByText(/填写修改要求后，点击开始修改/u)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toHaveClass("send-button");
    const sourceDescription = screen.getByText((_content, element) =>
      element?.tagName === "SPAN"
      && element.textContent === "必填，仅支持 PPTX；系统会复制原稿，不修改本地文件");
    expect(sourceDescription.querySelector("br")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("修改要求"), {
      target: { value: "只修改第 8–9 页的图表和结论" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("请上传需要修改的原始 PPT。")).toBeInTheDocument();
    expect(onStartConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "上传原始 PPT" }));
    expect(await screen.findByText("现有汇报.pptx")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onStartConversation).toHaveBeenCalledWith({
      mode: "reviseExisting",
      sourcePptxFileId: `file-${"c".repeat(64)}`,
      referenceFileIds: [],
      otherRequirements: "只修改第 8–9 页的图表和结论",
    }, { model: modelId, reasoningEffort: effort }));
    expect(onListTemplates).not.toHaveBeenCalled();
  });

  it("imports a Finder drop into the reviseExisting source slot", async () => {
    const source = new File(["pptx"], "现有汇报.pptx", {
      type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const onImportReferences = vi.fn(async () => [picked(source.name)]);
    render(
      <PptProFeature
        available
        onImportReferences={onImportReferences}
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    const dropTarget = screen.getByRole("button", { name: "上传原始 PPT" });
    fireEvent.drop(dropTarget, {
      dataTransfer: { files: [source], items: [], types: ["Files"] },
    });

    expect(await screen.findByText("现有汇报.pptx")).toBeInTheDocument();
    expect(onImportReferences).toHaveBeenCalledWith([source]);
  });

  it("imports Finder or WeChat file drops into reviseExisting references", async () => {
    const reference = new File(["archive"], "补充资料.zip", {
      type: "application/zip",
    });
    const onImportReferences = vi.fn(async () => [picked(reference.name)]);
    render(
      <PptProFeature
        available
        onImportReferences={onImportReferences}
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    const dropTarget = screen.getByRole("button", { name: "上传参考资料" });
    fireEvent.drop(dropTarget, {
      dataTransfer: {
        files: [],
        items: [{ kind: "file", getAsFile: () => reference }],
        types: ["Files"],
      },
    });

    expect(await screen.findByText("补充资料.zip")).toBeInTheDocument();
    expect(onImportReferences).toHaveBeenCalledWith([reference]);
  });

  it("reports and releases an unsupported reviseExisting picker result", async () => {
    const onReleaseFile = vi.fn(async () => undefined);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [])}
        onPickReferences={vi.fn(async () => [picked("notes.txt")])}
        onReleaseFile={onReleaseFile}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "上传参考资料" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("不支持 .txt 格式");
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    await waitFor(() => expect(onReleaseFile).toHaveBeenCalledWith(picked("notes.txt").id));
  });

  it("reports an unsupported reviseExisting reference format accurately", async () => {
    const unsupported = new File(["archive"], "materials.rar", {
      type: "application/vnd.rar",
    });
    const onImportReferences = vi.fn(async () => []);
    render(
      <PptProFeature
        available
        onImportReferences={onImportReferences}
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [])}
        onPickTemplate={vi.fn()}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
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

  it("keeps a precise PPTX-only message for an invalid source picker result", async () => {
    const onReleaseFile = vi.fn(async () => undefined);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [])}
        onPickSourcePptx={vi.fn(async () => picked("notes.txt"))}
        onReleaseFile={onReleaseFile}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "上传原始 PPT" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("原始文件仅支持 PPTX");
    expect(screen.getByRole("alert")).not.toHaveTextContent("请重试");
    await waitFor(() => expect(onReleaseFile).toHaveBeenCalledWith(picked("notes.txt").id));
  });

  it("maps the host source-type rejection to the same precise PPTX-only message", async () => {
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [])}
        onPickSourcePptx={vi.fn(async () => {
          throw new Error("PPT Pro file type is invalid.");
        })}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "上传原始 PPT" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("原始文件仅支持 PPTX");
  });

  it("preserves reviseExisting draft and files after a Local Backend start failure", async () => {
    const onStartConversation = vi.fn()
      .mockRejectedValueOnce(new Error("copy failed"))
      .mockResolvedValueOnce(undefined);
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickSourcePptx={async () => picked("原稿.pptx")}
        onRemoveTemplate={vi.fn()}
        onStartConversation={onStartConversation}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "上传原始 PPT" }));
    expect(await screen.findByText("原稿.pptx")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("修改要求"), {
      target: { value: "把第 2 页数字更新" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("未能开始修改，请检查原稿后重试。")).toBeInTheDocument();
    expect(screen.getByLabelText("修改要求")).toHaveValue("把第 2 页数字更新");
    expect(screen.getByText("原稿.pptx")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(onStartConversation).toHaveBeenCalledTimes(2));
  });

  it("shows preparation progress and a specific cloud-placeholder recovery message", async () => {
    let rejectStart!: (error: unknown) => void;
    const startPending = new Promise<never>((_resolve, reject) => {
      rejectStart = reject;
    });
    render(
      <PptProFeature
        available
        onImportTemplate={vi.fn()}
        onListTemplates={vi.fn(async () => [personal])}
        onPickSourcePptx={async () => picked("云端原稿.pptx")}
        onRemoveTemplate={vi.fn()}
        onStartConversation={vi.fn(() => startPending)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /修改现有 PPT/u }));
    fireEvent.click(screen.getByRole("button", { name: "上传原始 PPT" }));
    await screen.findByText("云端原稿.pptx");
    fireEvent.change(screen.getByLabelText("修改要求"), {
      target: { value: "修改第 2 页" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByRole("status")).toHaveTextContent("正在检查并准备原稿");
    expect(screen.getByRole("button", { name: "正在处理上一条消息" })).toBeDisabled();

    rejectStart(new LocalApiError(422, {
      code: "ppt_pro_source_not_local",
      message: "Source is not local.",
    }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "所选文件尚未下载到本机，请在系统文件管理器中下载完成后再重试。",
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByLabelText("修改要求")).toHaveValue("修改第 2 页");
    expect(screen.getByText("云端原稿.pptx")).toBeInTheDocument();
  });
});
