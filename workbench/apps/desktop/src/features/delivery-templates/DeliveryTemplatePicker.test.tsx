import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  DeliveryTemplatePicker,
  localTemplateChoice,
  pptTemplateChoice,
} from "./DeliveryTemplatePicker";
import type { PptProTemplate } from "../../local-backend/ppt-pro/contracts";
import {
  pickPptProFiles,
  releasePptProFile,
} from "../../platform/ppt-pro-file-import";
vi.mock("../../platform/ppt-pro-file-import", () => ({
  pickPptProFiles: vi.fn(),
  releasePptProFile: vi.fn(async () => {}),
}));
const template: PptProTemplate = {
  id: "template-1",
  kind: "personal",
  displayName: "投资研究",
  sourceSha256: "a".repeat(64),
  sizeBytes: 200,
  status: "ready",
  availableRoles: ["body"],
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});
it.each(["auto", "light", "dark"] as const)("passes the selected %s design to PPT Pro without inventing a template ID", async (surface) => {
  const onSelect = vi.fn();
  render(<DeliveryTemplatePicker disabled={false} pickFiles={vi.fn()} onSelect={onSelect}
    catalog={{ listPptTemplates: async () => [] }} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "模板" })));
  fireEvent.click(screen.getByRole("button", { name: { auto: "智能设计", light: "默认白色", dark: "默认黑色" }[surface] }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(pptTemplateChoice(undefined, surface));
  const instruction = onSelect.mock.calls[0][0].instruction;
  expect(instruction).toContain(JSON.stringify({ type: "smartDesign", surface }));
  expect(instruction).not.toContain("templateId=");
});
it("preserves the ready PPT template identity and blocks unfinished compilation", () => {
  const choice = pptTemplateChoice(template);
  expect(choice.instruction).toContain('templateId="template-1"');
  expect(choice.instruction).toContain(template.sourceSha256);
  expect(() =>
    pptTemplateChoice({ ...template, status: "compiling" }),
  ).toThrow();
});

it("imports through the PPT Pro native resource boundary, polls readiness and selects only after preview", async () => {
  vi.useFakeTimers();
  const imported = { ...template, status: "compiling" as const };
  const listPptTemplates = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValue([template]);
  const importPptTemplate = vi.fn(async () => imported);
  vi.mocked(pickPptProFiles).mockResolvedValue([
    {
      id: "owned-file",
      name: "投资研究.pptx",
      sha256: "a".repeat(64),
      sizeBytes: 200,
    },
  ]);
  const onSelect = vi.fn();
  render(
    <DeliveryTemplatePicker
      disabled={false}
      pickFiles={vi.fn()}
      onSelect={onSelect}
      catalog={{ listPptTemplates, importPptTemplate }}
    />,
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "模板" })),
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "上传 PPTX 模板" })),
  );
  expect(pickPptProFiles).toHaveBeenCalledExactlyOnceWith("template");
  expect(importPptTemplate).toHaveBeenCalledExactlyOnceWith({
    fileId: "owned-file",
    displayName: "投资研究",
  });
  expect(releasePptProFile).toHaveBeenCalledExactlyOnceWith("owned-file");
  expect(
    screen.getByRole("button", { name: "选择模板 投资研究" }),
  ).toBeDisabled();
  expect(onSelect).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  const ready = screen.getByRole("button", { name: "选择模板 投资研究" });
  expect(ready).toBeEnabled();
  fireEvent.click(ready);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(pptTemplateChoice(template));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(listPptTemplates).toHaveBeenCalledTimes(2);
});

it("stops polling on close and allows failed compilation to be retried", async () => {
  vi.useFakeTimers();
  const listPptTemplates = vi.fn(async () => [
    { ...template, status: "invalid" as const },
  ]);
  const recompilePptTemplate = vi.fn(async () => ({
    ...template,
    status: "compiling" as const,
  }));
  render(
    <DeliveryTemplatePicker
      disabled={false}
      pickFiles={vi.fn()}
      onSelect={vi.fn()}
      catalog={{ listPptTemplates, recompilePptTemplate }}
    />,
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "模板" })),
  );
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: "重新解析模板 投资研究" }),
    ),
  );
  expect(recompilePptTemplate).toHaveBeenCalledExactlyOnceWith(template.id);
  fireEvent.click(screen.getByRole("button", { name: "模板" }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(210_000);
  });
  expect(listPptTemplates).toHaveBeenCalledTimes(1);
});

it("releases a native selection returned after unmount without importing or selecting it", async () => {
  let resolve!: (files: Awaited<ReturnType<typeof pickPptProFiles>>) => void;
  vi.mocked(pickPptProFiles).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const importPptTemplate = vi.fn(),
    onSelect = vi.fn();
  const { unmount } = render(
    <DeliveryTemplatePicker
      disabled={false}
      pickFiles={vi.fn()}
      onSelect={onSelect}
      catalog={{ listPptTemplates: async () => [], importPptTemplate }}
    />,
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "模板" })),
  );
  fireEvent.click(screen.getByRole("button", { name: "上传 PPTX 模板" }));
  unmount();
  await act(async () =>
    resolve([
      {
        id: "late-file",
        name: "late.pptx",
        sha256: "b".repeat(64),
        sizeBytes: 10,
      },
    ]),
  );
  expect(releasePptProFile).toHaveBeenCalledExactlyOnceWith("late-file");
  expect(importPptTemplate).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});
it("admits only one matching native Office template and retains it as an attachment", () => {
  const attachment = {
    name: "model.xlsx",
    path: "/staging/model.xlsx",
    kind: "file" as const,
  };
  expect(localTemplateChoice("xlsx", [attachment])).toMatchObject({
    attachment,
  });
  expect(localTemplateChoice("xlsx", [attachment]).instruction).toContain(
    "重算",
  );
  expect(() => localTemplateChoice("docx", [attachment])).toThrow();
  expect(() => localTemplateChoice("xlsx", [attachment, attachment])).toThrow();
});
it("lets a user select a local Word template from the shared picker", async () => {
  const onSelect = vi.fn();
  const attachment = {
    name: "brief.docx",
    path: "/staging/brief.docx",
    kind: "file" as const,
  };
  render(
    <DeliveryTemplatePicker
      disabled={false}
      pickFiles={async () => [attachment]}
      onSelect={onSelect}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "模板" }));
  fireEvent.click(screen.getByRole("button", { name: "Word" }));
  fireEvent.click(screen.getByRole("button", { name: "选择本地 DOCX 模板" }));
  await vi.waitFor(() =>
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ attachment }),
    ),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows actual template preview, version, page roles and readiness before selection", async () => {
  const createObjectURL = vi.fn(() => "blob:template-preview");
  const revokeObjectURL = vi.fn();
  const originalCreate = Object.getOwnPropertyDescriptor(
    URL,
    "createObjectURL",
  );
  const originalRevoke = Object.getOwnPropertyDescriptor(
    URL,
    "revokeObjectURL",
  );
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: revokeObjectURL,
  });
  const loadPptTemplatePreview = vi.fn(
    async () => new Blob(["<svg/>"], { type: "image/svg+xml" }),
  );
  const onSelect = vi.fn();
  try {
    const { unmount } = render(
      <DeliveryTemplatePicker
        disabled={false}
        pickFiles={async () => []}
        onSelect={onSelect}
        catalog={{
          listPptTemplates: async () => [
            template,
            {
              ...template,
              id: "pending",
              displayName: "待解析模板",
              status: "compiling",
            },
          ],
          loadPptTemplatePreview,
        }}
      />,
    );
    expect(loadPptTemplatePreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "模板" }));
    const ready = await screen.findByRole("button", {
      name: "选择模板 投资研究",
    });
    await vi.waitFor(() =>
      expect(ready.querySelector("img")).toHaveAttribute(
        "src",
        "blob:template-preview",
      ),
    );
    expect(ready).toHaveTextContent("版本 aaaaaaaaaaaa");
    expect(ready).toHaveTextContent("可用页型：正文");
    expect(ready).toHaveTextContent("个人模板 · 可用");
    expect(
      screen.getByRole("button", { name: "选择模板 待解析模板" }),
    ).toBeDisabled();
    expect(loadPptTemplatePreview).toHaveBeenCalledExactlyOnceWith(
      "template-1",
    );
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(ready);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(
      pptTemplateChoice(template),
    );
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:template-preview");
  } finally {
    cleanup();
    if (originalCreate)
      Object.defineProperty(URL, "createObjectURL", originalCreate);
    else delete (URL as unknown as Record<string, unknown>).createObjectURL;
    if (originalRevoke)
      Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
    else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  }
});
/**
 * 证明：入口文字独立成元素，窄工具栏才能只收文字、保留图标入口。
 * 类别：核心回归（Renderer 组件契约），与本文件其余的模板导入/轮询用例不同组。
 * Fixture owner / 隔离：组件自身渲染，无共享 fixture。
 * 触发：trigger 内的标签结构或 Composer 工具栏收缩规则变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/delivery-templates/DeliveryTemplatePicker.test.tsx
 * 不证明：真实浏览器下的收缩几何（由 conversation-css.test.ts 与人工核对覆盖）。
 */
it("keeps the trigger label in its own element so the toolbar can collapse it", () => {
  render(
    <DeliveryTemplatePicker
      disabled={false}
      pickFiles={vi.fn()}
      onSelect={vi.fn()}
      catalog={{ listPptTemplates: async () => [] }}
    />,
  );
  const trigger = screen.getByRole("button", { name: "模板" });
  expect(trigger.querySelector(".delivery-templates__label")?.textContent).toBe(
    "模板",
  );
});
