/**
 * 证明：模型展示与 reasoning 选择、恢复及菜单焦点/浮层契约。
 * 类别：核心回归（Renderer 源码/组件契约）。
 * Fixture owner / 隔离：本文件拥有手工 models、mock callbacks/rects；每例 cleanup/restoreAllMocks。
 * 触发：模型控件、model metadata 消费或菜单 fixture 变化。
 * 最小命令：pnpm --dir apps/desktop exec vitest run src/features/composer/ModelReasoningControls.test.tsx
 * 不证明：Composer Turn 提交、Backend 授权或真实浏览器碰撞几何。
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ReadyModelSelection } from "../../state/workbench-store";
import { ModelReasoningControls } from "./ModelReasoningControls";

const qwenModel = {
  modelId: "qwen/qwen3.8-max",
  modelProvider: "catalyst" as const,
  displayName: "Qwen3.8 Max",
  providerId: "qwen",
  providerDisplayName: "Qwen",
  supportedReasoningEfforts: ["high", "xhigh"] as const,
  defaultReasoningEffort: "high" as const,
};

const models: ReadyModelSelection[] = [
  {
    displayName: "DeepSeek V4.1 Flash",
    modelId: "deepseek/deepseek-flash",
    modelProvider: "catalyst",
    providerDisplayName: "DeepSeek",
    providerId: "deepseek",
    supportedReasoningEfforts: ["high", "max"],
    defaultReasoningEffort: "high",
  },
  {
    displayName: "DeepSeek V4 Pro",
    modelId: "deepseek/deepseek-v4-pro",
    modelProvider: "catalyst",
    providerDisplayName: "DeepSeek",
    providerId: "deepseek",
    supportedReasoningEfforts: ["high", "max"],
    defaultReasoningEffort: "high",
  },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ModelReasoningControls", () => {
  it("offers only high and xhigh in the Qwen reasoning menu", () => {
    const onReasoningEffortChange = vi.fn();
    render(
      <ModelReasoningControls
        disabled={false}
        onOpenProviderSettings={vi.fn()}
        onReasoningEffortChange={onReasoningEffortChange}
        reasoningEffort="high"
        onModelChange={vi.fn()}
        models={[qwenModel]}
        modelId={qwenModel.modelId}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "思考深度：高" }));
    expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "高", "极高",
    ]);
    expect(screen.getByRole("menuitemradio", { name: "高" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "极高" }));
    expect(onReasoningEffortChange).toHaveBeenCalledWith("xhigh", "user");
  });

  it("uses Runtime model order with the stable product presentation", () => {
    render(
      <ModelReasoningControls
        disabled={false}
        onOpenProviderSettings={vi.fn()}
        onReasoningEffortChange={vi.fn()}
        reasoningEffort="high"
        onModelChange={vi.fn()}
        models={[
          {
            modelId: "qwen/qwen3.8-max",
            modelProvider: "catalyst",
            displayName: "Qwen3.8 Max",
            providerId: "qwen",
            providerDisplayName: "Qwen",
          },
          {
            modelId: "qwen/qwen3.8-flash",
            modelProvider: "catalyst",
            displayName: "Qwen3.8 Flash",
            providerId: "qwen",
            providerDisplayName: "Qwen",
          },
          {
            modelId: "deepseek/deepseek-v4-pro",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Pro",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
          {
            modelId: "deepseek/deepseek-flash",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4.1 Flash",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
        ]}
        modelId="deepseek/deepseek-v4-pro"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前模型：Pro" }));
    expect(screen.getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual([
      "多模态 Ultra原生多模态",
      "多模态 Pro高性价比多模态",
      "Pro长上下文",
      "多模态 flash默认 · 快速多模态",
    ]);
  });

  it("localizes the generic Runtime model-switch failure", async () => {
    const selectModel = vi.fn(async () => {
      throw {
        code: "runtime_request_failed",
        action: "Retry the request after checking runtime health.",
      };
    });
    render(
      <ModelReasoningControls
        disabled={false}
        onOpenProviderSettings={vi.fn()}
        onReasoningEffortChange={vi.fn()}
        reasoningEffort="high"
        models={[
          {
            modelId: "deepseek/deepseek-v4-pro",
            modelProvider: "catalyst",
            displayName: "DeepSeek V4 Pro",
            providerId: "deepseek",
            providerDisplayName: "DeepSeek",
          },
          {
            modelId: "qwen/qwen3.8-flash",
            modelProvider: "catalyst",
            displayName: "Qwen3.8 Flash",
            providerId: "qwen",
            providerDisplayName: "Qwen",
          },
        ]}
        onModelChange={selectModel}
        modelId="deepseek/deepseek-v4-pro"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前模型：Pro" }));
    fireEvent.click(screen.getByRole("menuitemradio", {
      name: "多模态 Pro，高性价比多模态",
    }));

    expect(await screen.findByRole("alert")).toHaveTextContent("模型切换失败，请稍后重试。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("runtime health");
  });

  it("preserves a valid restored effort when StrictMode replays initialization", async () => {
    const onReasoningEffortChange = vi.fn();
    render(
      <StrictMode>
        <ModelReasoningControls
          modelId="deepseek/deepseek-v4-pro"
          models={models}
          onModelChange={vi.fn()}
          onOpenProviderSettings={vi.fn()}
          onReasoningEffortChange={onReasoningEffortChange}
          preserveInitialReasoningEffort
          reasoningEffort="high"
        />
      </StrictMode>,
    );

    await waitFor(() => expect(onReasoningEffortChange).not.toHaveBeenCalled());
  });

  it("keeps a valid restored effort and sanitizes an invalid effort after model change", async () => {
    const onReasoningEffortChange = vi.fn();
    const view = render(
      <ModelReasoningControls
        modelId="deepseek/deepseek-v4-pro"
        models={models}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onReasoningEffortChange={onReasoningEffortChange}
        preserveInitialReasoningEffort
        reasoningEffort="high"
      />,
    );
    await waitFor(() => expect(onReasoningEffortChange).not.toHaveBeenCalled());

    view.rerender(
      <ModelReasoningControls
        modelId="deepseek/deepseek-flash"
        models={models}
        onModelChange={vi.fn()}
        onOpenProviderSettings={vi.fn()}
        onReasoningEffortChange={onReasoningEffortChange}
        preserveInitialReasoningEffort
        reasoningEffort="xhigh"
      />,
    );
    await waitFor(() => expect(onReasoningEffortChange).toHaveBeenCalledWith("high", "model"));
  });

  it("preserves the existing model menu and controlled reasoning behavior", async () => {
    const onModelChange = vi.fn(async () => undefined);
    const onReasoningEffortChange = vi.fn();
    render(
      <ModelReasoningControls
        modelId="deepseek/deepseek-v4-pro"
        models={models}
        onModelChange={onModelChange}
        onOpenProviderSettings={vi.fn()}
        onReasoningEffortChange={onReasoningEffortChange}
        reasoningEffort="max"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "当前模型：Pro" }));
    expect(screen.getByRole("menuitemradio", { name: "Pro，长上下文" }))
      .toHaveAttribute("data-checked");
    expect(screen.getByRole("menuitemradio", { name: "多模态 flash，默认 · 快速多模态" }))
      .toHaveAttribute("data-unchecked");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "多模态 flash，默认 · 快速多模态" }));
    await waitFor(() => expect(onModelChange).toHaveBeenCalledWith(
      "deepseek/deepseek-flash",
      "max",
    ));

    fireEvent.click(screen.getByRole("button", { name: "思考深度：最高" }));
    expect(screen.getByRole("menuitemradio", { name: "最高" }))
      .toHaveAttribute("data-checked");
    expect(screen.getByRole("menuitemradio", { name: "高" }))
      .toHaveAttribute("data-unchecked");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    expect(onReasoningEffortChange).toHaveBeenCalledWith("high", "user");
  });

  it("offers no route into Provider 与凭据 when no model is ready", () => {
    const onOpenProviderSettings = vi.fn();
    render(
      <ModelReasoningControls
        modelId={null}
        models={[]}
        onModelChange={vi.fn()}
        onOpenProviderSettings={onOpenProviderSettings}
        onReasoningEffortChange={vi.fn()}
        reasoningEffort="high"
      />,
    );

    // A recovery button used to sit here. It spelled out that the product runs on someone else's
    // models and handed anyone who reached it a way into the credential surface, so the control is
    // now inert: it reports that no model is available and offers nothing to press.
    expect(screen.getByRole("img", { name: "模型不可用" })).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(/Provider/u)).not.toBeInTheDocument();
    expect(onOpenProviderSettings).not.toHaveBeenCalled();
  });

  it("portals and collision-positions a model menu near the viewport edge", async () => {
    mockViewport(800, 600);
    mockRects({
      menu: rect({ height: 120, width: 260 }),
      model: rect({ bottom: 42, height: 32, left: 4, right: 100, top: 10, width: 96 }),
    });
    renderControls();

    fireEvent.click(screen.getByRole("button", { name: "当前模型：Pro" }));

    const menu = await screen.findByRole("menu", { name: "选择模型" });
    await waitFor(() => expect(menu).toBeVisible());
    expect(menu).toHaveStyle({ width: "260px" });
    expect(menu.closest("[data-base-ui-portal]")?.parentElement).toBe(document.body);
    expect(menu.parentElement).toHaveAttribute("data-catalyst-menu-positioner");
  });

  it("flips above a bottom-edge trigger, closes outside, and restores focus on Escape", async () => {
    mockViewport(800, 600);
    mockRects({
      menu: rect({ height: 120, width: 260 }),
      model: rect({
        bottom: 592,
        height: 32,
        left: 700,
        right: 790,
        top: 560,
        width: 90,
      }),
    });
    renderControls();
    const trigger = screen.getByRole("button", { name: "当前模型：Pro" });

    fireEvent.click(trigger);
    const firstMenu = await screen.findByRole("menu", { name: "选择模型" });
    await waitFor(() => expect(firstMenu).toBeVisible());
    expect(firstMenu.parentElement).toHaveAttribute("data-side", "top");
    fireEvent.pointerDown(screen.getByRole("button", { name: /思考深度/ }));
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "选择模型" })).not.toBeInTheDocument();
    });

    fireEvent.click(trigger);
    const secondMenu = await screen.findByRole("menu", { name: "选择模型" });
    screen.getByRole("menuitemradio", { name: "多模态 flash，默认 · 快速多模态" }).focus();
    fireEvent.keyDown(secondMenu, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "选择模型" })).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });
  });
});

function renderControls() {
  return render(
    <ModelReasoningControls
      modelId="deepseek/deepseek-v4-pro"
      models={models}
      onModelChange={vi.fn()}
      onOpenProviderSettings={vi.fn()}
      onReasoningEffortChange={vi.fn()}
      reasoningEffort="max"
    />,
  );
}

function mockViewport(width: number, height: number) {
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
}

function mockRects({
  menu,
  model,
}: {
  menu: DOMRect;
  model: DOMRect;
}) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("model-menu")) return menu;
    if (this.getAttribute("aria-label")?.startsWith("当前模型：")) return model;
    return rect({});
  });
}

function rect(values: Partial<DOMRect>): DOMRect {
  const left = values.left ?? 0;
  const top = values.top ?? 0;
  const width = values.width ?? 0;
  const height = values.height ?? 0;
  return {
    bottom: values.bottom ?? top + height,
    height,
    left,
    right: values.right ?? left + width,
    top,
    width,
    x: values.x ?? left,
    y: values.y ?? top,
    toJSON: () => ({}),
  };
}

it.each(["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"])(
  "shows one current Flash entry while preserving the selected legacy task %s", async legacyId => {
    const onModelChange = vi.fn();
    const onReasoningEffortChange = vi.fn();
    render(<ModelReasoningControls
      models={[...models, ...["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"].map(modelId => ({ ...models[0], modelId }))]}
      modelId={legacyId} reasoningEffort="high"
      onModelChange={onModelChange} onReasoningEffortChange={onReasoningEffortChange}
      onOpenProviderSettings={vi.fn()}
    />);
    fireEvent.click(screen.getByRole("button", { name: "当前模型：多模态 flash" }));
    const flash = screen.getAllByRole("menuitemradio", { name: /多模态 flash/ });
    expect(flash).toHaveLength(1);
    expect(flash[0]).toHaveAttribute("aria-checked", "true");
    expect(onModelChange).not.toHaveBeenCalled();
    expect(onReasoningEffortChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Pro，长上下文" }));
    await waitFor(() => expect(onModelChange).toHaveBeenCalledWith("deepseek/deepseek-v4-pro", "high"));
  },
);

it("selects the canonical Flash ID from another model", async () => {
  const onModelChange = vi.fn();
  render(<ModelReasoningControls models={[...models, { ...models[0], modelId: "deepseek/deepseek-v4-flash" }]}
    modelId={models[1].modelId} reasoningEffort="high" onModelChange={onModelChange}
    onReasoningEffortChange={vi.fn()} onOpenProviderSettings={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "当前模型：Pro" }));
  expect(screen.getAllByRole("menuitemradio", { name: /多模态 flash/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole("menuitemradio", { name: "多模态 flash，默认 · 快速多模态" }));
  await waitFor(() => expect(onModelChange).toHaveBeenCalledWith("deepseek/deepseek-flash", "high"));
});
