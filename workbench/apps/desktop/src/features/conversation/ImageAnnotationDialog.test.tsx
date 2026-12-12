import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-error";
import {
  ImageAnnotationDialog,
  type ImageAnnotationDraft,
} from "./ImageAnnotationDialog";

describe("ImageAnnotationDialog", () => {
  afterEach(cleanup);

  beforeEach(() => {
    const context = {
      beginPath: vi.fn(),
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })),
      lineTo: vi.fn(),
      moveTo: vi.fn(),
      putImageData: vi.fn(),
      restore: vi.fn(),
      save: vi.fn(),
      setTransform: vi.fn(),
      stroke: vi.fn(),
      strokeRect: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((callback) => callback(new Blob(["jpeg"], { type: "image/jpeg" })));
  });

  it("offers the approved visual tools and returns a flattened JPEG draft", async () => {
    const onApply = vi.fn<(draft: ImageAnnotationDraft) => Promise<void>>(async () => undefined);
    render(
      <ImageAnnotationDialog
        name="generated.png"
        onApply={onApply}
        onClose={() => undefined}
        source="data:image/png;base64,cG5n"
      />,
    );

    expect(screen.getByRole("button", { name: "涂鸦" })).toHaveAttribute("aria-pressed", "true");
    for (const name of ["线框", "箭头", "橡皮", "撤销", "重做", "清除标注"]) {
      expect(screen.getByRole("button", { name })).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "线框" }));
    expect(screen.getByRole("button", { name: "线框" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByRole("textbox", { name: "局部编辑要求" }), {
      target: { value: "删除红框中的杯子，其他都不要改变" },
    });
    fireEvent.click(screen.getByRole("button", { name: "使用标注继续编辑" }));

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    const draft = onApply.mock.calls[0]?.[0];
    expect(draft?.prompt).toBe("删除红框中的杯子，其他都不要改变");
    expect(draft?.file).toBeInstanceOf(File);
    expect(draft?.file.name).toBe("generated-annotated.jpg");
    expect(draft?.file.type).toBe("image/jpeg");
    expect(HTMLCanvasElement.prototype.toBlob).toHaveBeenCalledWith(
      expect.any(Function),
      "image/jpeg",
      0.9,
    );
  });

  it("exposes add delete replace and modify as prompt helpers", () => {
    render(
      <ImageAnnotationDialog
        name="generated.png"
        onApply={async () => undefined}
        onClose={() => undefined}
        source="data:image/png;base64,cG5n"
      />,
    );

    for (const name of ["增加", "删除", "替换", "修改"]) {
      expect(screen.getByRole("button", { name })).toBeVisible();
    }
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.getByRole("textbox", { name: "局部编辑要求" }))
      .toHaveValue("删除标注位置中的内容，其他内容都不要改变");
  });

  it("keeps the annotation draft and shows the exact apply diagnostic", async () => {
    render(
      <ImageAnnotationDialog
        name="generated.png"
        onApply={async () => {
          throw new LocalApiError(422, {
            code: "image_annotation_rejected",
            message: "The annotated image could not be prepared.",
            action: "Adjust the annotation and retry.",
            diagnostic: {
              source: "local-core",
              rawCode: "ANNOTATION_MASK_INVALID",
              rawMessage: "flattened annotation mask dimensions did not match",
              rawAction: null,
            },
          });
        }}
        onClose={() => undefined}
        source="data:image/png;base64,cG5n"
      />,
    );
    const prompt = screen.getByRole("textbox", { name: "局部编辑要求" });
    fireEvent.change(prompt, { target: { value: "保留这段编辑要求" } });
    fireEvent.click(screen.getByRole("button", { name: "使用标注继续编辑" }));

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "image_annotation_rejected",
    );
    expect(screen.getByLabelText("原始错误信息"))
      .toHaveTextContent("flattened annotation mask dimensions did not match");
    expect(prompt).toHaveValue("保留这段编辑要求");
  });

  it("closes with Escape but not by pressing the backdrop", () => {
    const onClose = vi.fn();
    render(
      <ImageAnnotationDialog
        name="generated.png"
        onApply={async () => undefined}
        onClose={onClose}
        source="data:image/png;base64,cG5n"
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "图片交互编辑器" });
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
