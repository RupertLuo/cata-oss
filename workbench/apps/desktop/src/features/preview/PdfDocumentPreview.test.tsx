import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pdfMock = vi.hoisted(() => {
  const pages = new Map<
    number,
    {
      getViewport: ReturnType<typeof vi.fn>;
      render: ReturnType<typeof vi.fn>;
    }
  >();
  return {
    getDocument: vi.fn(),
    pages,
    workerOptions: { workerSrc: "" },
  };
});

vi.mock("pdfjs-dist", () => ({
  getDocument: pdfMock.getDocument,
  GlobalWorkerOptions: pdfMock.workerOptions,
}));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: "mock-pdf-worker.mjs",
}));

import { PdfDocumentPreview } from "./PdfDocumentPreview";

type ObserverRecord = {
  callback: IntersectionObserverCallback;
  disconnect: ReturnType<typeof vi.fn>;
  observe: ReturnType<typeof vi.fn>;
  options?: IntersectionObserverInit;
};

let observers: ObserverRecord[] = [];
let renderPage: ReturnType<typeof vi.fn<(pageNumber: number) => void>>;
let pdfDocument: {
  getPage: ReturnType<typeof vi.fn>;
  numPages: number;
};
let loadingTask: {
  destroy: ReturnType<typeof vi.fn>;
  promise: Promise<typeof pdfDocument>;
};

class IntersectionObserverStub {
  disconnect = vi.fn();
  observe = vi.fn();
  unobserve = vi.fn();
  root = null;
  rootMargin = "";
  thresholds = [];

  constructor(
    callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit,
  ) {
    observers.push({
      callback,
      disconnect: this.disconnect,
      observe: this.observe,
      options,
    });
  }

  takeRecords() {
    return [];
  }
}

function page(pageNumber: number) {
  const current = pdfMock.pages.get(pageNumber);
  if (!current) throw new Error(`missing page ${pageNumber}`);
  return current;
}

async function waitForObserver() {
  await waitFor(() => expect(observers).not.toHaveLength(0));
  const observer = observers.at(-1);
  if (!observer) throw new Error("missing observer");
  return observer;
}

async function intersectPages(pageNumbers: number[], isIntersecting = true) {
  const observer = await waitForObserver();
  const entries = pageNumbers.map((pageNumber) => ({
    isIntersecting,
    target: document.querySelector(
      `[data-page-number="${pageNumber}"]`,
    ) as Element,
  })) as IntersectionObserverEntry[];
  await act(async () => observer.callback(entries, {} as IntersectionObserver));
}

function createPdfMock(numPages = 160) {
  renderPage = vi.fn<(pageNumber: number) => void>();
  pdfMock.pages.clear();
  for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
    const render = vi.fn(() => {
      renderPage(pageNumber);
      return { promise: Promise.resolve(), cancel: vi.fn() };
    });
    pdfMock.pages.set(pageNumber, {
      getViewport: vi.fn(({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 840 * scale,
      })),
      render,
    });
  }
  pdfDocument = {
    getPage: vi.fn(async (pageNumber: number) => page(pageNumber)),
    numPages,
  };
  loadingTask = {
    destroy: vi.fn(async () => undefined),
    promise: Promise.resolve(pdfDocument),
  };
  pdfMock.getDocument.mockReturnValue(loadingTask);
}

beforeEach(() => {
  observers = [];
  createPdfMock();
  vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    {} as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("PdfDocumentPreview", () => {
  it("renders sharp Retina pixels while preserving page and evidence layout", async () => {
    vi.stubGlobal("devicePixelRatio", 2);
    createPdfMock(1);
    render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1])}
        onDocumentFailure={vi.fn()}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={0.5}
      />,
    );
    await intersectPages([1]);
    await waitFor(() => expect(page(1).render).toHaveBeenCalled());
    const canvas = document.querySelector("canvas")!;
    expect(canvas.style.width).toBe("450px");
    expect(canvas.style.height).toBe("630px");
    expect(canvas.width).toBe(900);
    expect(canvas.height).toBe(1260);
    expect(page(1).render).toHaveBeenCalledWith(
      expect.objectContaining({ transform: [2, 0, 0, 2, 0, 0] }),
    );
  });

  it("positions a cited page inside its own reader after painting and does not pin later scrolling", async () => {
    createPdfMock(3);
    const root = document.createElement("div");
    const rect = (top: number, height = 600) => ({
      top,
      bottom: top + height,
      left: 0,
      right: 600,
      width: 600,
      height,
      x: 0,
      y: top,
      toJSON() {},
    });
    vi.spyOn(root, "getBoundingClientRect").mockImplementation(() => rect(100));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return rect(
          this.getAttribute("data-page-number") === "2"
            ? 1000 - root.scrollTop
            : 0,
        );
      },
    );
    const props = {
      bytes: new Uint8Array([1, 2, 3]),
      evidence: { title: "Policy", digest: "a".repeat(64), page: 2 },
      onDocumentFailure: vi.fn(),
      scrollRoot: { current: root },
      zoom: 1,
    };
    const view = render(<PdfDocumentPreview {...props} />);
    await waitFor(() => expect(root.scrollTop).toBe(848));
    expect(screen.getByRole("textbox", { name: "PDF 页码" })).toHaveValue("2");
    expect(page(2).render).toHaveBeenCalled();
    root.scrollTop = 20;
    view.rerender(<PdfDocumentPreview {...props} zoom={0.8} />);
    await waitFor(() => expect(page(2).render).toHaveBeenCalledTimes(2));
    expect(root.scrollTop).toBe(20);
  });

  it("creates stable placeholders and lazily renders only intersecting pages", async () => {
    const scrollRoot = document.createElement("div");
    const onLayoutReady = vi.fn();
    render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={vi.fn()}
        onLayoutReady={onLayoutReady}
        scrollRoot={{ current: scrollRoot }}
        zoom={1}
      />,
    );

    expect(await screen.findAllByTestId("pdf-page-placeholder")).toHaveLength(
      160,
    );
    expect(renderPage).not.toHaveBeenCalled();
    const observer = await waitForObserver();
    expect(observer.options).toMatchObject({
      root: scrollRoot,
      rootMargin: "100% 0px",
    });
    expect(observer.observe).toHaveBeenCalledTimes(160);
    expect(observer.observe).toHaveBeenCalledWith(
      screen.getByLabelText("PDF 第 1 页"),
    );
    expect(onLayoutReady).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("PDF 第 1 页")).toHaveStyle({
      aspectRatio: "900 / 1260",
    });

    await intersectPages([1, 2, 3]);
    await waitFor(() => expect(renderPage).toHaveBeenCalledTimes(3));
    expect(onLayoutReady).toHaveBeenCalledOnce();
  });

  it("keeps no more than eight painted canvases", async () => {
    const firstCancel = vi.fn();
    page(1).render.mockImplementationOnce(() => {
      renderPage(1);
      return { promise: Promise.resolve(), cancel: firstCancel };
    });
    const view = render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={vi.fn()}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );
    await screen.findAllByTestId("pdf-page-placeholder");

    await intersectPages([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await waitFor(() =>
      expect(view.container.querySelectorAll("canvas")).toHaveLength(8),
    );
    expect(renderPage).toHaveBeenCalledTimes(8);

    const firstCanvas = screen
      .getByLabelText("PDF 第 1 页")
      .querySelector("canvas");
    expect(firstCanvas).not.toBeNull();
    await intersectPages([1], false);
    await waitFor(() => expect(page(9).render).toHaveBeenCalledOnce());
    expect(view.container.querySelectorAll("canvas")).toHaveLength(8);
    expect(
      screen.getByLabelText("PDF 第 1 页").querySelector("canvas"),
    ).toBeNull();
    expect(firstCanvas).toHaveProperty("width", 0);
    expect(firstCanvas).toHaveProperty("height", 0);
    expect(firstCancel).toHaveBeenCalledOnce();
  });

  it("isolates a page render failure and keeps other pages usable", async () => {
    const cancel = vi.fn();
    const onDocumentFailure = vi.fn();
    page(4).render.mockImplementationOnce(() => ({
      promise: Promise.reject(new Error("bad page")),
      cancel,
    }));
    render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={onDocumentFailure}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );
    await screen.findAllByTestId("pdf-page-placeholder");

    await intersectPages([4, 5]);
    expect(await screen.findByText("第 4 页无法渲染")).toBeVisible();
    expect(
      screen.getByLabelText("PDF 第 5 页").querySelector("canvas"),
    ).not.toBeNull();
    expect(onDocumentFailure).not.toHaveBeenCalled();
  });

  it("removes a page with no canvas context and retries it when it becomes visible again", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValueOnce(null)
      .mockReturnValue({} as CanvasRenderingContext2D);
    render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={vi.fn()}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );
    await screen.findAllByTestId("pdf-page-placeholder");

    await intersectPages([1]);
    expect(await screen.findByText("第 1 页无法渲染")).toBeVisible();
    expect(page(1).render).not.toHaveBeenCalled();

    await intersectPages([1]);
    await waitFor(() => expect(page(1).render).toHaveBeenCalledOnce());
    expect(screen.queryByText("第 1 页无法渲染")).not.toBeInTheDocument();
    expect(
      screen.getByLabelText("PDF 第 1 页").querySelector("canvas"),
    ).not.toBeNull();
  });

  it("ignores a cancelled render that rejects after a new document is active", async () => {
    let rejectOldRender!: (error: unknown) => void;
    const cancel = vi.fn();
    page(1).render.mockReturnValueOnce({
      promise: new Promise((_resolve, reject) => {
        rejectOldRender = reject;
      }),
      cancel,
    });
    const onDocumentFailure = vi.fn();
    const props = {
      bytes: new Uint8Array([1, 2, 3]),
      onDocumentFailure,
      scrollRoot: { current: document.createElement("div") },
      zoom: 1,
    };
    const view = render(<PdfDocumentPreview {...props} />);
    await screen.findAllByTestId("pdf-page-placeholder");
    await intersectPages([1]);
    await waitFor(() => expect(page(1).render).toHaveBeenCalledOnce());

    view.rerender(
      <PdfDocumentPreview {...props} bytes={new Uint8Array([4, 5, 6])} />,
    );
    await waitFor(() => expect(pdfMock.getDocument).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(observers.length).toBeGreaterThan(1));
    await intersectPages([2]);
    await waitFor(() => expect(page(2).render).toHaveBeenCalledOnce());
    await act(async () => rejectOldRender(new Error("cancelled late")));

    expect(cancel).toHaveBeenCalledOnce();
    expect(screen.queryByText("第 1 页无法渲染")).not.toBeInTheDocument();
    expect(
      screen.getByLabelText("PDF 第 2 页").querySelector("canvas"),
    ).not.toBeNull();
    expect(onDocumentFailure).not.toHaveBeenCalled();
  });

  it("cancels renders and destroys the loading task on unmount", async () => {
    const cancel = vi.fn();
    page(1).render.mockReturnValueOnce({
      promise: new Promise(() => undefined),
      cancel,
    });
    const view = render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={vi.fn()}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );
    await screen.findAllByTestId("pdf-page-placeholder");
    await intersectPages([1]);
    await waitFor(() => expect(page(1).render).toHaveBeenCalledOnce());

    view.unmount();
    expect(cancel).toHaveBeenCalled();
    expect(loadingTask.destroy).toHaveBeenCalledOnce();
  });

  it("leaves a document that finishes loading after unmount to the destroyed loading task", async () => {
    let finishLoading!: (document: typeof pdfDocument) => void;
    loadingTask.promise = new Promise((resolve) => {
      finishLoading = resolve;
    });
    pdfMock.getDocument.mockReturnValue(loadingTask);
    const view = render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={vi.fn()}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );
    await waitFor(() => expect(pdfMock.getDocument).toHaveBeenCalledOnce());

    view.unmount();
    expect(loadingTask.destroy).toHaveBeenCalledOnce();
    await act(async () => finishLoading(pdfDocument));
    expect(loadingTask.destroy).toHaveBeenCalledOnce();
  });

  it("destroys the previous loading task when the PDF bytes change", async () => {
    const props = {
      bytes: new Uint8Array([1, 2, 3]),
      onDocumentFailure: vi.fn(),
      scrollRoot: { current: document.createElement("div") },
      zoom: 1,
    };
    const view = render(<PdfDocumentPreview {...props} />);
    await screen.findAllByTestId("pdf-page-placeholder");

    view.rerender(
      <PdfDocumentPreview {...props} bytes={new Uint8Array([4, 5, 6])} />,
    );
    await waitFor(() => expect(pdfMock.getDocument).toHaveBeenCalledTimes(2));
    expect(loadingTask.destroy).toHaveBeenCalledOnce();
  });

  it("re-renders only the active window at the new zoom", async () => {
    const props = {
      bytes: new Uint8Array([1, 2, 3]),
      onDocumentFailure: vi.fn(),
      scrollRoot: { current: document.createElement("div") },
      zoom: 1,
    };
    const view = render(<PdfDocumentPreview {...props} />);
    await screen.findAllByTestId("pdf-page-placeholder");
    await intersectPages([1]);
    await waitFor(() => expect(renderPage).toHaveBeenCalledTimes(1));

    view.rerender(<PdfDocumentPreview {...props} zoom={1.5} />);
    await waitFor(() =>
      expect(page(1).getViewport).toHaveBeenLastCalledWith({
        rotation: 0,
        scale: 2.25,
      }),
    );
    expect(renderPage).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("PDF 第 2 页")).toHaveStyle({
      "--pdf-page-width": "1350px",
    });
  });

  it("reports a document load failure exactly once", async () => {
    const failure = new Error("bad document");
    loadingTask.promise = Promise.reject(failure);
    const onDocumentFailure = vi.fn();
    pdfMock.getDocument.mockReturnValue(loadingTask);

    render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={onDocumentFailure}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );

    await waitFor(() => expect(onDocumentFailure).toHaveBeenCalledOnce());
    expect(onDocumentFailure).toHaveBeenCalledWith(failure);
  });

  it("exposes centered reader controls for zoom, page navigation, fit, and rotation", async () => {
    createPdfMock(3);
    const onFitWidth = vi.fn();
    const onZoomChange = vi.fn();
    render(
      <PdfDocumentPreview
        bytes={new Uint8Array([1, 2, 3])}
        onDocumentFailure={vi.fn()}
        onFitWidth={onFitWidth}
        onZoomChange={onZoomChange}
        scrollRoot={{ current: document.createElement("div") }}
        zoom={1}
      />,
    );

    expect(
      await screen.findByRole("toolbar", { name: "PDF 阅读工具" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "缩小" }));
    expect(onZoomChange).toHaveBeenCalledWith(0.9);
    fireEvent.click(screen.getByRole("button", { name: "适应宽度" }));
    expect(onFitWidth).toHaveBeenCalledOnce();

    const pageInput = screen.getByRole("textbox", { name: "PDF 页码" });
    fireEvent.change(pageInput, { target: { value: "3" } });
    fireEvent.blur(pageInput);
    expect(pageInput).toHaveValue("3");

    fireEvent.click(screen.getByRole("button", { name: "向右旋转" }));
    await intersectPages([1]);
    await waitFor(() => {
      expect(page(1).getViewport).toHaveBeenLastCalledWith({
        rotation: 90,
        scale: 1.5,
      });
    });
  });
});

it("changes citation pages without reloading the document or repainting retained canvases", async () => {
  createPdfMock(2);
  const bytes = new Uint8Array([1]);
  const props = { bytes, onDocumentFailure: vi.fn(), scrollRoot: { current: document.createElement("div") }, zoom: 1 };
  const view = render(<PdfDocumentPreview {...props} evidence={{ title: "First", digest: "a".repeat(64), page: 1 }} />);
  await intersectPages([1, 2]);
  await waitFor(() => expect(page(2).render).toHaveBeenCalledTimes(1));
  const canvases = [...document.querySelectorAll("canvas")];
  view.rerender(<PdfDocumentPreview {...props} evidence={{ title: "Second", digest: "a".repeat(64), page: 2 }} />);
  await waitFor(() => expect(screen.getByRole("textbox", { name: "PDF 页码" })).toHaveValue("2"));
  expect(pdfMock.getDocument).toHaveBeenCalledTimes(1);
  expect(page(1).render).toHaveBeenCalledTimes(1);
  expect(page(2).render).toHaveBeenCalledTimes(1);
  expect([...document.querySelectorAll("canvas")]).toEqual(canvases);
});
