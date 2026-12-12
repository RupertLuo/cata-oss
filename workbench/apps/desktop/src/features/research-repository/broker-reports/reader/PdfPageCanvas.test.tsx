import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const textLayer = vi.hoisted(() => ({ cancel: vi.fn(), render: vi.fn(async () => undefined) }));
vi.mock("pdfjs-dist", () => ({
  TextLayer: class {
    cancel = textLayer.cancel;
    render = textLayer.render;
  },
}));

import type { BrokerPdfDocument } from "./pdfjs";
import { PdfPageCanvas } from "./PdfPageCanvas";

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PdfPageCanvas", () => {
  it("cancels page work and releases page and canvas resources on unmount", async () => {
    const cancel = vi.fn();
    const cleanupPage = vi.fn();
    const page = {
      cleanup: cleanupPage,
      getViewport: vi.fn(({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
        scale,
      })),
      render: vi.fn(() => ({ cancel, promise: Promise.resolve() })),
      streamTextContent: vi.fn(() => ({})),
      userUnit: 1,
    };
    const document = { getPage: vi.fn(async () => page), numPages: 1 } as unknown as BrokerPdfDocument;
    const view = render(
      <PdfPageCanvas document={document} pageNumber={1} />,
    );
    await waitFor(() => expect(page.render).toHaveBeenCalledOnce());
    const canvas = screen.getByLabelText("PDF 第 1 页");
    expect((canvas as HTMLCanvasElement).width).toBeGreaterThan(0);

    view.unmount();

    expect(cancel).toHaveBeenCalledOnce();
    expect(textLayer.cancel).toHaveBeenCalledOnce();
    expect(cleanupPage).toHaveBeenCalledOnce();
    expect((canvas as HTMLCanvasElement).width).toBe(0);
    expect((canvas as HTMLCanvasElement).height).toBe(0);
  });
});
