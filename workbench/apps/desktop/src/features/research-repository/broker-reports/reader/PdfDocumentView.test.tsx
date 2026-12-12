import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BrokerPdfDocument } from "./pdfjs";
import {
  PdfDocumentView,
  type PdfDocumentViewHandle,
} from "./PdfDocumentView";

vi.mock("./PdfPageCanvas", () => ({
  PdfPageCanvas: ({
    onFailed,
    onRendered,
    pageNumber,
  }: {
    onFailed?(): void;
    onRendered?(): void;
    pageNumber: number;
  }) => (
    <>
      <button data-testid={`pdf-canvas-${pageNumber}`} onClick={onRendered} type="button">
        第 {pageNumber} 页
      </button>
      <button data-testid={`pdf-canvas-failure-${pageNumber}`} onClick={onFailed} type="button">
        第 {pageNumber} 页失败
      </button>
    </>
  ),
}));

const document = {
  numPages: 3,
  getPage: vi.fn(),
} as unknown as BrokerPdfDocument;

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PdfDocumentView", () => {
  it("lays out every page continuously but renders canvases only near the viewport", () => {
    render(
      <PdfDocumentView
        document={document}
        onPositionChange={vi.fn()}
      />,
    );

    expect(screen.getAllByTestId("pdf-page-slot")).toHaveLength(3);
    expect(screen.getByTestId("pdf-canvas-1")).toBeVisible();
    expect(screen.queryByTestId("pdf-canvas-2")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pdf-canvas-3")).not.toBeInTheDocument();

    const secondPage = screen.getAllByTestId("pdf-page-slot")[1];
    act(() => FakeIntersectionObserver.forTarget(secondPage).setIntersecting(true));
    expect(screen.getByTestId("pdf-canvas-2")).toBeVisible();
    act(() => FakeIntersectionObserver.forTarget(secondPage).setIntersecting(false));
    expect(screen.queryByTestId("pdf-canvas-2")).not.toBeInTheDocument();
  });

  it("restores a saved page offset and exposes page navigation", () => {
    const onPositionChange = vi.fn();
    const ref = createRef<PdfDocumentViewHandle>();
    render(
      <PdfDocumentView
        document={document}
        initialPosition={{ pageNumber: 2, pageOffset: 36 }}
        onPositionChange={onPositionChange}
        ref={ref}
      />,
    );
    const viewport = screen.getByTestId("pdf-document-viewport");
    const slots = screen.getAllByTestId("pdf-page-slot");
    Object.defineProperty(slots[0], "offsetTop", { configurable: true, value: 0 });
    Object.defineProperty(slots[1], "offsetTop", { configurable: true, value: 800 });
    Object.defineProperty(slots[2], "offsetTop", { configurable: true, value: 1_600 });

    act(() => ref.current?.restorePosition());
    expect(viewport.scrollTop).toBe(836);
    act(() => ref.current?.scrollToPage(3));
    expect(viewport.scrollTop).toBe(1_600);
    expect(onPositionChange).toHaveBeenLastCalledWith({ pageNumber: 3, pageOffset: 0 });

    viewport.scrollTop = 845;
    fireEvent.scroll(viewport);
    expect(onPositionChange).toHaveBeenLastCalledWith({ pageNumber: 2, pageOffset: 45 });
  });

  it("reports only a successful initial-page canvas render", () => {
    const onInitialPageRendered = vi.fn();
    render(
      <PdfDocumentView
        document={document}
        onInitialPageRendered={onInitialPageRendered}
        onPositionChange={vi.fn()}
      />,
    );

    const secondPage = screen.getAllByTestId("pdf-page-slot")[1];
    act(() => FakeIntersectionObserver.forTarget(secondPage).setIntersecting(true));
    fireEvent.click(screen.getByTestId("pdf-canvas-2"));
    expect(onInitialPageRendered).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("pdf-canvas-1"));
    expect(onInitialPageRendered).toHaveBeenCalledOnce();
  });

  it("reports a successful restored-page render without waiting for page one", () => {
    const onInitialPageRendered = vi.fn();
    render(
      <PdfDocumentView
        document={document}
        initialPosition={{ pageNumber: 3, pageOffset: 84 }}
        onInitialPageRendered={onInitialPageRendered}
        onPositionChange={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("pdf-canvas-1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("pdf-canvas-3"));
    expect(onInitialPageRendered).toHaveBeenCalledOnce();
  });

  it("reports only a failed initial-page canvas render", () => {
    const onInitialPageFailed = vi.fn();
    render(
      <PdfDocumentView
        document={document}
        onInitialPageFailed={onInitialPageFailed}
        onPositionChange={vi.fn()}
      />,
    );

    const secondPage = screen.getAllByTestId("pdf-page-slot")[1];
    act(() => FakeIntersectionObserver.forTarget(secondPage).setIntersecting(true));
    fireEvent.click(screen.getByTestId("pdf-canvas-failure-2"));
    expect(onInitialPageFailed).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("pdf-canvas-failure-1"));
    expect(onInitialPageFailed).toHaveBeenCalledOnce();
  });

  it("reports a failed restored-page render without waiting for page one", () => {
    const onInitialPageFailed = vi.fn();
    render(
      <PdfDocumentView
        document={document}
        initialPosition={{ pageNumber: 3, pageOffset: 84 }}
        onInitialPageFailed={onInitialPageFailed}
        onPositionChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("pdf-canvas-failure-3"));
    expect(onInitialPageFailed).toHaveBeenCalledOnce();
  });
});

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly callback: IntersectionObserverCallback;
  target: Element | null = null;

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  static forTarget(target: Element): FakeIntersectionObserver {
    const observer = FakeIntersectionObserver.instances.find((item) => item.target === target);
    if (!observer) throw new Error("observer_not_found");
    return observer;
  }

  observe(target: Element) {
    this.target = target;
  }

  disconnect() {}

  unobserve() {}

  setIntersecting(isIntersecting: boolean) {
    if (!this.target) return;
    this.callback([{ isIntersecting, target: this.target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}
