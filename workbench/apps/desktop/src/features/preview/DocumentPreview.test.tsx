import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";

const pdfDocumentPreviewSpy = vi.hoisted(() => vi.fn());

vi.mock("./PdfDocumentPreview", () => ({
  PdfDocumentPreview: (props: {
    bytes: Uint8Array;
    onLayoutReady?: () => void;
    onZoomChange?: (zoom: number) => void;
    zoom: number;
  }) => {
    pdfDocumentPreviewSpy(props);
    return (
      <div data-testid="bounded-pdf-preview">
        <input
          aria-label="缩放比例"
          readOnly
          value={`${Math.round(props.zoom * 100)}%`}
        />
      </div>
    );
  },
}));

vi.mock("./LocalHtmlWebview", () => ({
  LocalHtmlWebview: ({
    onZoomChange,
    url,
    zoom,
  }: {
    onZoomChange?: (zoom: number) => void;
    url: string;
    zoom?: number;
  }) => (
    <button
      data-testid="local-html-webview"
      data-url={url}
      data-zoom={zoom}
      onClick={() => onZoomChange?.(1.01)}
      type="button"
    >
      WebView
    </button>
  ),
}));

import { DocumentPreview } from "./DocumentPreview";

let bodyWidth = 872;
let scaleNaturalWidth = 800;
let resizeCallbacks: ResizeObserverCallback[] = [];

class ResizeObserverStub {
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(callback: ResizeObserverCallback) {
    resizeCallbacks.push(callback);
  }
}

function okTextBytes(text: string) {
  const bytes = new TextEncoder().encode(text);
  return {
    status: "ok" as const,
    name: "report.txt",
    mimeType: "text/plain",
    base64: btoa(String.fromCharCode(...bytes)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

beforeEach(() => {
  bodyWidth = 872;
  scaleNaturalWidth = 800;
  resizeCallbacks = [];
  pdfDocumentPreviewSpy.mockClear();
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:document-preview");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.stubGlobal("catalystDesktop", {
    readFileBytes: vi.fn(async () => ({
      status: "ok" as const,
      name: "minutes.png",
      mimeType: "image/png",
      base64: "AA==",
    })),
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("document-preview-body") ? bodyWidth : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.classList.contains("cata-office-editor-preview")) {
        return {
          bottom: 650,
          height: 600,
          left: 320,
          right: 320 + bodyWidth,
          top: 50,
          width: bodyWidth,
          x: 320,
          y: 50,
          toJSON: () => ({}),
        };
      }
      const zoom = Number(this.style.zoom || 1);
      const width = this.classList.contains("document-preview-scale")
        ? scaleNaturalWidth * zoom
        : 0;
      return {
        bottom: 0,
        height: 0,
        left: 0,
        right: width,
        top: 0,
        width,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DocumentPreview", () => {
  it("releases an image Blob URL when its preview unmounts", async () => {
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    expect(
      await screen.findByRole("img", { name: "minutes.png" }),
    ).toHaveAttribute("src", "blob:document-preview");

    view.unmount();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:document-preview");
  });

  it("gives a viewBox-only SVG an explicit layout size", async () => {
    const source =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"></svg>';
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "slide.svg",
        mimeType: "image/svg+xml",
        base64: Buffer.from(source, "utf8").toString("base64"),
      })),
    });

    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "slide.svg", path: "D:/slides/slide.svg" }}
      />,
    );

    const image = await screen.findByRole("img", { name: "slide.svg" });
    expect(image).toHaveAttribute("width", "1280");
    expect(image).toHaveAttribute("height", "720");
  });

  it("surfaces an image decoder failure", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "broken.png", path: "D:/images/broken.png" }}
      />,
    );

    fireEvent.error(await screen.findByRole("img", { name: "broken.png" }));

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "document_preview_render_failed",
    );
  });

  it("keeps restoring non-PDF scroll as soon as its content is loaded", async () => {
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => okTextBytes("remembered text")),
    });
    render(
      <DocumentPreview
        initialScrollTop={310}
        onOpenWithDefault={vi.fn()}
        target={{ name: "report.txt", path: "D:/reports/report.txt" }}
      />,
    );

    expect(await screen.findByText("remembered text")).toBeVisible();
    expect(
      (document.querySelector(".document-preview-body") as HTMLDivElement)
        .scrollTop,
    ).toBe(310);
  });

  it("retains the initial scroll snapshot through StrictMode effect replay", async () => {
    const loading = deferred<ReturnType<typeof okTextBytes>>();
    const onScrollChange = vi.fn();
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(() => loading.promise),
    });
    render(
      <StrictMode>
        <DocumentPreview
          initialScrollTop={315}
          onOpenWithDefault={vi.fn()}
          onScrollChange={onScrollChange}
          target={{ name: "report.txt", path: "D:/reports/report.txt" }}
        />
      </StrictMode>,
    );
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    body.scrollTop = 0;
    fireEvent.scroll(body);
    expect(onScrollChange).not.toHaveBeenCalledWith(0);

    loading.resolve(okTextBytes("strict text"));
    expect(await screen.findByText("strict text")).toBeVisible();
    expect(body.scrollTop).toBe(315);
    expect(onScrollChange).not.toHaveBeenCalledWith(0);
  });

  it("fits a PDF after its asynchronous placeholder layout becomes measurable", async () => {
    bodyWidth = 672;
    scaleNaturalWidth = 0;
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "long.pdf",
        mimeType: "application/pdf",
        base64: "AQID",
      })),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "long.pdf", path: "D:/reports/long.pdf" }}
      />,
    );

    expect(await screen.findByTestId("bounded-pdf-preview")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
      "100%",
    );
    scaleNaturalWidth = 800;
    act(() => pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].onLayoutReady?.());

    expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
      "75%",
    );
  });

  it("does not let a late PDF layout reset an explicit user zoom", async () => {
    scaleNaturalWidth = 0;
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "long.pdf",
        mimeType: "application/pdf",
        base64: "AQID",
      })),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "long.pdf", path: "D:/reports/long.pdf" }}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    fireEvent.wheel(body, {
      ctrlKey: true,
      deltaY: -1_000,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
    });
    expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
      "106%",
    );

    scaleNaturalWidth = 800;
    act(() => pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].onLayoutReady?.());
    expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
      "106%",
    );
  });

  it("does not let a queued auto-fit RAF overwrite a later manual zoom", async () => {
    bodyWidth = 672;
    scaleNaturalWidth = 800;
    let nextRaf = 1;
    const queuedRafs = new Map<number, FrameRequestCallback>();
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        const id = nextRaf;
        nextRaf += 1;
        queuedRafs.set(id, callback);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => queuedRafs.delete(id)),
    );
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "long.pdf",
        mimeType: "application/pdf",
        base64: "AQID",
      })),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "long.pdf", path: "D:/reports/long.pdf" }}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    await waitFor(() => expect(queuedRafs.size).toBeGreaterThan(0));

    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    fireEvent.wheel(body, {
      ctrlKey: true,
      deltaY: -1_000,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
    });
    expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
      "106%",
    );

    act(() => {
      for (const [id, callback] of queuedRafs) {
        queuedRafs.delete(id);
        callback(0);
      }
    });
    expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
      "106%",
    );
  });

  it("restores PDF scroll only after asynchronous placeholder layout is ready", async () => {
    let nextRaf = 1;
    const queuedRafs = new Map<number, FrameRequestCallback>();
    const flushRafs = () => {
      for (const [id, callback] of queuedRafs) {
        queuedRafs.delete(id);
        callback(0);
      }
    };
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        const id = nextRaf;
        nextRaf += 1;
        queuedRafs.set(id, callback);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => queuedRafs.delete(id)),
    );
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "long.pdf",
        mimeType: "application/pdf",
        base64: "AQID",
      })),
    });
    render(
      <DocumentPreview
        initialScrollTop={420}
        onOpenWithDefault={vi.fn()}
        target={{ name: "long.pdf", path: "D:/reports/long.pdf" }}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    let layoutReady = false;
    let storedScrollTop = 0;
    Object.defineProperty(body, "scrollTop", {
      configurable: true,
      get: () => storedScrollTop,
      set: (value: number) => {
        storedScrollTop = layoutReady ? value : 0;
      },
    });

    act(flushRafs);
    expect(body.scrollTop).toBe(0);
    layoutReady = true;
    act(() => pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].onLayoutReady?.());
    act(flushRafs);

    expect(body.scrollTop).toBe(420);
  });

  it("ignores an old PDF layout-ready callback after switching documents", async () => {
    let nextRaf = 1;
    const queuedRafs = new Map<number, FrameRequestCallback>();
    const flushRafs = () => {
      for (const [id, callback] of queuedRafs) {
        queuedRafs.delete(id);
        callback(0);
      }
    };
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        const id = nextRaf;
        nextRaf += 1;
        queuedRafs.set(id, callback);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => queuedRafs.delete(id)),
    );
    const readFileBytes = vi.fn(async (path: string) => ({
      status: "ok" as const,
      name: path.endsWith("first.pdf") ? "first.pdf" : "second.pdf",
      mimeType: "application/pdf",
      base64: path.endsWith("first.pdf") ? "AQID" : "BAUG",
    }));
    vi.stubGlobal("catalystDesktop", { readFileBytes });
    const view = render(
      <DocumentPreview
        initialScrollTop={420}
        onOpenWithDefault={vi.fn()}
        target={{ name: "first.pdf", path: "D:/reports/first.pdf" }}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    const oldProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!oldProps) throw new Error("missing old PDF props");
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    let layoutReady = false;
    let storedScrollTop = 0;
    Object.defineProperty(body, "scrollTop", {
      configurable: true,
      get: () => storedScrollTop,
      set: (value: number) => {
        storedScrollTop = layoutReady ? value : 0;
      },
    });
    act(flushRafs);

    view.rerender(
      <DocumentPreview
        initialScrollTop={640}
        onOpenWithDefault={vi.fn()}
        target={{ name: "second.pdf", path: "D:/reports/second.pdf" }}
      />,
    );
    await waitFor(() => expect(readFileBytes).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].bytes).not.toBe(
        oldProps.bytes,
      ),
    );
    const newProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!newProps) throw new Error("missing new PDF props");
    act(flushRafs);

    act(() => oldProps.onLayoutReady?.());
    act(flushRafs);
    expect(body.scrollTop).toBe(0);
    layoutReady = true;
    act(() => newProps.onLayoutReady?.());
    act(flushRafs);

    expect(body.scrollTop).toBe(640);
  });

  it("hands PDF bytes and zoom to the bounded renderer without outer double-scaling", async () => {
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "long.pdf",
        mimeType: "application/pdf",
        base64: "AQID",
      })),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "long.pdf", path: "D:/reports/long.pdf" }}
      />,
    );

    expect(await screen.findByTestId("bounded-pdf-preview")).toBeVisible();
    expect(pdfDocumentPreviewSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bytes: new Uint8Array([1, 2, 3]),
        zoom: 1,
      }),
    );
    expect(document.querySelector(".document-preview-scale")).toHaveStyle({
      zoom: "1",
    });

    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    fireEvent.wheel(body, {
      ctrlKey: true,
      deltaY: -1_000,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
    });
    await waitFor(() =>
      expect(pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].zoom).toBeCloseTo(
        1.06,
        2,
      ),
    );
    expect(document.querySelector(".document-preview-scale")).toHaveStyle({
      zoom: "1",
    });
  });

  it("reloads the same preview target when reloadKey changes", async () => {
    const readFileBytes = vi
      .fn()
      .mockResolvedValueOnce(okTextBytes("first version"))
      .mockResolvedValueOnce(okTextBytes("second version"));
    vi.stubGlobal("catalystDesktop", { readFileBytes });
    const target = { name: "report.txt", path: "D:/work/report.txt" };
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        reloadKey={1}
        target={target}
      />,
    );
    expect(await screen.findByText("first version")).toBeVisible();

    view.rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        reloadKey={2}
        target={target}
      />,
    );

    expect(await screen.findByText("second version")).toBeVisible();
    expect(readFileBytes).toHaveBeenCalledTimes(2);
  });

  it("does not let an older same-path load replace a reloaded preview", async () => {
    const first = deferred<ReturnType<typeof okTextBytes>>();
    const second = deferred<ReturnType<typeof okTextBytes>>();
    const readFileBytes = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal("catalystDesktop", { readFileBytes });
    const target = { name: "report.txt", path: "D:/work/report.txt" };
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        reloadKey={1}
        target={target}
      />,
    );
    view.rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        reloadKey={2}
        target={target}
      />,
    );

    second.resolve(okTextBytes("current"));
    expect(await screen.findByText("current")).toBeVisible();
    first.resolve(okTextBytes("stale"));
    await act(async () => undefined);
    expect(screen.queryByText("stale")).not.toBeInTheDocument();
  });

  it.each(["docx", "xlsx", "pptx", "csv"])(
    "mounts %s through the Cata Office host without reading preview bytes",
    async (extension) => {
      const open = vi.fn(async (path: string) => ({
        id: `editor:${path}`,
        fileId: `file:${path}`,
        rendererId: `renderer:${path}`,
        kind: "document" as const,
      }));
      const show = vi.fn(async () => undefined);
      const close = vi.fn(async () => true);
      const readFileBytes = vi.fn();
      vi.stubGlobal("catalystDesktop", {
        cataOffice: { open, show, hide: vi.fn(), resize: vi.fn(), close },
        readFileBytes,
      });
      const target = {
        name: `report.${extension}`,
        path: `D:/work/report.${extension}`,
      };
      const view = render(
        <DocumentPreview
          onOpenWithDefault={vi.fn()}
          reloadKey={1}
          target={target}
        />,
      );
      await waitFor(() => expect(open).toHaveBeenCalledWith(target.path));
      await waitFor(() => expect(show).toHaveBeenCalled());
      expect(document.querySelector(".document-preview-body")).toHaveClass(
        "is-cata-office",
      );
      expect(readFileBytes).not.toHaveBeenCalled();

      view.rerender(
        <DocumentPreview
          onOpenWithDefault={vi.fn()}
          reloadKey={2}
          target={target}
        />,
      );
      expect(open).toHaveBeenCalledTimes(1);

      view.unmount();
      await waitFor(() =>
        expect(close).toHaveBeenCalledWith(`editor:${target.path}`, {
          retainOnCancel: true,
        }),
      );
    },
  );

  it("opens TSV through the Office read-only session without a second renderer parser", async () => {
    const open = vi.fn(async () => ({ id: "tsv-reader", readOnly: true }));
    const readFileBytes = vi.fn();
    vi.stubGlobal("catalystDesktop", {
      cataOffice: {
        readOnlyPreviewV1: true,
        open,
        show: vi.fn(),
        hide: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
      },
      readFileBytes,
    });
    render(
      <DocumentPreview
        target={{ path: "/workspace/data.tsv", name: "数据" }}
        onOpenWithDefault={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("/workspace/data.tsv", {
        readOnly: true,
      }),
    );
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("table", { name: "表格内容" }),
    ).not.toBeInTheDocument();
  });

  it("defers an inactive Office tab until first activation and retains its editor lease", async () => {
    const open = vi.fn(async (path: string) => ({
      id: `editor:${path}`,
      fileId: `file:${path}`,
      rendererId: `renderer:${path}`,
      kind: "document" as const,
    }));
    const show = vi.fn(async () => undefined);
    const hide = vi.fn(async () => undefined);
    const close = vi.fn(async () => true);
    vi.stubGlobal("catalystDesktop", {
      cataOffice: { open, show, hide, resize: vi.fn(), close },
      readFileBytes: vi.fn(),
    });
    const target = { name: "dormant.docx", path: "D:/work/dormant.docx" };
    const view = render(
      <DocumentPreview
        active={false}
        onOpenWithDefault={vi.fn()}
        target={target}
      />,
    );

    await waitFor(() =>
      expect(document.querySelector(".document-preview-body")).toHaveClass(
        "is-cata-office",
      ),
    );
    expect(open).not.toHaveBeenCalled();

    view.rerender(
      <DocumentPreview active onOpenWithDefault={vi.fn()} target={target} />,
    );
    await waitFor(() => expect(open).toHaveBeenCalledWith(target.path));
    await waitFor(() => expect(show).toHaveBeenCalled());

    view.rerender(
      <DocumentPreview
        active={false}
        onOpenWithDefault={vi.fn()}
        target={target}
      />,
    );
    await waitFor(() =>
      expect(hide).toHaveBeenCalledWith(`editor:${target.path}`),
    );
    expect(close).not.toHaveBeenCalled();

    view.unmount();
    await waitFor(() =>
      expect(close).toHaveBeenCalledWith(`editor:${target.path}`, {
        retainOnCancel: true,
      }),
    );
  });

  it("preserves text scroll across a same-path reload without persisting loading collapse", async () => {
    const reloaded = deferred<ReturnType<typeof okTextBytes>>();
    const readFileBytes = vi
      .fn()
      .mockResolvedValueOnce(okTextBytes("first version"))
      .mockReturnValueOnce(reloaded.promise);
    const onScrollChange = vi.fn();
    vi.stubGlobal("catalystDesktop", { readFileBytes });
    const target = { name: "report.txt", path: "D:/work/report.txt" };
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={1}
        target={target}
      />,
    );
    await screen.findByText("first version");
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    body.scrollTop = 275;
    fireEvent.scroll(body);
    expect(onScrollChange).toHaveBeenLastCalledWith(275);

    view.rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={2}
        target={target}
      />,
    );
    body.scrollTop = 0;
    fireEvent.scroll(body);
    expect(onScrollChange).not.toHaveBeenCalledWith(0);

    reloaded.resolve(okTextBytes("second version"));
    expect(await screen.findByText("second version")).toBeVisible();
    expect(body.scrollTop).toBe(275);

    body.scrollTop = 360;
    fireEvent.scroll(body);
    expect(onScrollChange).toHaveBeenLastCalledWith(360);
  });

  it("restores same-path PDF scroll only for the new generation layout", async () => {
    const reloaded = deferred<{
      status: "ok";
      name: string;
      mimeType: string;
      base64: string;
    }>();
    const pdfBytes = (base64: string) => ({
      status: "ok" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      base64,
    });
    const readFileBytes = vi
      .fn()
      .mockResolvedValueOnce(pdfBytes("AQID"))
      .mockReturnValueOnce(reloaded.promise);
    const onScrollChange = vi.fn();
    vi.stubGlobal("catalystDesktop", { readFileBytes });
    const target = { name: "report.pdf", path: "D:/work/report.pdf" };
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={1}
        target={target}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    const oldProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!oldProps) throw new Error("missing old PDF props");
    act(() => oldProps.onLayoutReady?.());
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    body.scrollTop = 420;
    fireEvent.scroll(body);

    view.rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={2}
        target={target}
      />,
    );
    body.scrollTop = 0;
    fireEvent.scroll(body);
    expect(onScrollChange).not.toHaveBeenCalledWith(0);
    act(() => oldProps.onLayoutReady?.());
    expect(body.scrollTop).toBe(0);

    reloaded.resolve(pdfBytes("BAUG"));
    await waitFor(() =>
      expect(pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].bytes).toEqual(
        new Uint8Array([4, 5, 6]),
      ),
    );
    const currentProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!currentProps) throw new Error("missing current PDF props");
    act(() => currentProps.onLayoutReady?.());

    expect(body.scrollTop).toBe(420);
  });

  it("lets an explicit PDF citation take precedence over the tab scroll snapshot", async () => {
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok",
        name: "policy.pdf",
        mimeType: "application/pdf",
        base64: "AQID",
      })),
    });
    render(
      <DocumentPreview
        initialScrollTop={420}
        onOpenWithDefault={vi.fn()}
        target={{
          name: "policy.pdf",
          path: "D:/work/policy.pdf",
          evidence: {
            title: "Policy",
            digest:
              "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
            page: 2,
          },
        }}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    body.scrollTop = 850;
    act(() => pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].onLayoutReady?.());
    expect(body.scrollTop).toBe(850);
  });

  it("retains the first snapshot across consecutive same-path PDF reloads", async () => {
    const second = deferred<{
      status: "ok";
      name: string;
      mimeType: string;
      base64: string;
    }>();
    const third = deferred<{
      status: "ok";
      name: string;
      mimeType: string;
      base64: string;
    }>();
    const pdfBytes = (base64: string) => ({
      status: "ok" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      base64,
    });
    const readFileBytes = vi
      .fn()
      .mockResolvedValueOnce(pdfBytes("AQID"))
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const onScrollChange = vi.fn();
    vi.stubGlobal("catalystDesktop", { readFileBytes });
    const target = { name: "report.pdf", path: "D:/work/report.pdf" };
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={1}
        target={target}
      />,
    );
    await screen.findByTestId("bounded-pdf-preview");
    const initialProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!initialProps) throw new Error("missing initial PDF props");
    act(() => initialProps.onLayoutReady?.());
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    body.scrollTop = 480;
    fireEvent.scroll(body);
    expect(onScrollChange).toHaveBeenLastCalledWith(480);

    view.rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={2}
        target={target}
      />,
    );
    body.scrollTop = 0;
    fireEvent.scroll(body);
    second.resolve(pdfBytes("BAUG"));
    await waitFor(() =>
      expect(pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].bytes).toEqual(
        new Uint8Array([4, 5, 6]),
      ),
    );
    const secondProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!secondProps) throw new Error("missing second PDF props");

    view.rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        onScrollChange={onScrollChange}
        reloadKey={3}
        target={target}
      />,
    );
    act(() => secondProps.onLayoutReady?.());
    expect(body.scrollTop).toBe(0);
    third.resolve(pdfBytes("BwgJ"));
    await waitFor(() =>
      expect(pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0].bytes).toEqual(
        new Uint8Array([7, 8, 9]),
      ),
    );
    const currentProps = pdfDocumentPreviewSpy.mock.calls.at(-1)?.[0];
    if (!currentProps) throw new Error("missing current PDF props");
    act(() => currentProps.onLayoutReady?.());

    expect(body.scrollTop).toBe(480);
    expect(onScrollChange).not.toHaveBeenCalledWith(0);
  });

  it("records one owner when the Cata Office host rejects an editor open", async () => {
    const record = vi.fn(async () => undefined);
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { record },
      cataOffice: {
        open: vi.fn(async () => {
          throw new Error("editor failed to start");
        }),
        show: vi.fn(),
        hide: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
      },
      readFileBytes: vi.fn(),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "broken.pptx", path: "D:/broken.pptx" }}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "document_preview_render_failed",
    );
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "document-preview.render",
      }),
    );
  });

  it("renders the exact native read diagnostic in one error notice", async () => {
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "failed" as const,
        code: "file_read_failed",
        message: "The selected file could not be read.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "EACCES",
          rawMessage: "access denied by the local filesystem",
        },
      })),
    });

    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.md", path: "D:/meeting/minutes.md" }}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveAttribute(
      "data-error-code",
      "file_read_failed",
    );
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent(
      "access denied by the local filesystem",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("reads workspace targets through the authorized workspace bridge", async () => {
    const readFileBytes = vi.fn();
    const readWorkspaceFileBytes = vi.fn(async () => ({
      status: "ok" as const,
      name: "report.md",
      mimeType: "text/markdown",
      base64: "IyBSZXBvcnQ=",
    }));
    vi.stubGlobal("catalystDesktop", {
      readFileBytes,
      readWorkspaceFileBytes,
    });
    const root = {
      key: "thread:thread-1",
      kind: "taskWorkspace" as const,
      label: "任务文件",
      target: { type: "threadWorkspace" as const, threadId: "thread-1" },
      displayPath: "C:/managed/thread-1/w",
    };

    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{
          path: "C:/managed/thread-1/w/report.md",
          name: "report.md",
          root,
          rootKey: root.key,
          relativePath: "report.md",
        }}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "Report" }),
    ).toBeVisible();
    expect(readWorkspaceFileBytes).toHaveBeenCalledWith(
      root.target,
      "report.md",
    );
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  it("refits an automatically fitted document when its panel becomes narrower", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{
          mimeType: "image/png",
          name: "minutes.png",
          path: "/meeting/minutes.png",
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
        "100%",
      ),
    );
    // The observer is created by an effect, which is not guaranteed to have flushed just because
    // the toolbar rendered — asserting it synchronously made this fail under load.
    await waitFor(() => expect(resizeCallbacks).toHaveLength(1));

    bodyWidth = 472;
    act(() => resizeCallbacks[0]?.([], {} as ResizeObserver));

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
        "50%",
      ),
    );
  });

  it("preserves a manual zoom choice when its panel changes size", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{
          mimeType: "image/png",
          name: "minutes.png",
          path: "/meeting/minutes.png",
        }}
      />,
    );

    const input = await screen.findByRole("textbox", { name: "缩放比例" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "150%" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("150%");

    bodyWidth = 472;
    act(() => resizeCallbacks[0]?.([], {} as ResizeObserver));

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
        "150%",
      ),
    );
  });

  it("edits a custom percentage and commits it on Enter or blur", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );

    const input = await screen.findByRole("textbox", { name: "缩放比例" });
    fireEvent.focus(input);
    expect(input).toHaveValue("100%");
    expect((input as HTMLInputElement).selectionStart).toBe(0);
    expect((input as HTMLInputElement).selectionEnd).toBe(4);

    fireEvent.change(input, { target: { value: "83%" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("83%");

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "72" } });
    fireEvent.blur(input);
    expect(input).toHaveValue("72%");

    bodyWidth = 472;
    act(() => resizeCallbacks[0]?.([], {} as ResizeObserver));
    expect(input).toHaveValue("72%");
  });

  it("clamps valid custom percentages and restores invalid drafts", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "500" } });
    fireEvent.blur(input);
    expect(input).toHaveValue("400%");

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "83.5" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("400%");
  });

  it("cancels a custom percentage edit with Escape", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "175" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(input).toHaveValue("100%");
    expect(input).not.toHaveFocus();
  });

  it("opens presets only from the dropdown trigger", async () => {
    const user = userEvent.setup();
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });

    await user.click(input);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "打开缩放选项" }));
    expect(screen.getByRole("menu")).toBeVisible();
  });

  it("resets an uncommitted zoom draft when the preview target changes", async () => {
    const { rerender } = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "175" } });

    rerender(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "appendix.png", path: "/meeting/appendix.png" }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "缩放比例" })).toHaveValue(
        "100%",
      ),
    );
  });

  it("applies small continuous zoom changes for modified trackpad wheel events", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;

    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -4,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
    });
    fireEvent(body, wheel);

    expect(input).toHaveValue("101%");
  });

  it("caps a large modified wheel event", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;

    fireEvent.wheel(body, {
      metaKey: true,
      deltaY: -1_000,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
    });
    expect(input).toHaveValue("106%");
  });

  it("leaves an ordinary wheel event untouched", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "minutes.png", path: "/meeting/minutes.png" }}
      />,
    );
    const input = await screen.findByRole("textbox", { name: "缩放比例" });
    const body = document.querySelector(
      ".document-preview-body",
    ) as HTMLDivElement;
    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -40,
    });

    body.dispatchEvent(wheel);

    expect(wheel.defaultPrevented).toBe(false);
    expect(input).toHaveValue("100%");
  });

  it("renders a Markdown deliverable as a document instead of dumping its syntax", async () => {
    const markdown = [
      "# 今日新闻汇总",
      "",
      "| 指标 | 值 |",
      "| --- | --- |",
      "| 涨幅 | 465% |",
      "",
      "详见 [来源](https://example.com/a) 与 [附录.md](D:/tmp/附录.md)。",
    ].join("\n");
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "今日新闻.md",
        mimeType: "text/markdown",
        base64: Buffer.from(markdown, "utf8").toString("base64"),
      })),
    });
    const openFilePath = vi.fn();
    render(
      <DocumentPreview
        onOpenFilePath={openFilePath}
        onOpenWithDefault={vi.fn()}
        target={{ name: "今日新闻.md", path: "D:/tmp/今日新闻.md" }}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "今日新闻汇总" }),
    ).toBeVisible();
    expect(screen.getByRole("table")).toBeVisible();
    expect(screen.queryByText(/^# 今日新闻汇总/)).not.toBeInTheDocument();

    // Web links hand off to the embedded browser; local paths reopen the preview.
    expect(screen.getByRole("link", { name: "来源" })).toHaveAttribute(
      "data-inapp-link",
      "true",
    );
    fireEvent.click(screen.getByRole("link", { name: "附录.md" }));
    expect(openFilePath).toHaveBeenCalledWith("D:/tmp/附录.md");
    expect(document.querySelector(".document-preview-header")).toBeNull();
    expect(document.querySelector(".document-preview-actions")).toBeNull();
  });

  it("routes source files into the editor-like code surface without a duplicate title", async () => {
    vi.stubGlobal("catalystDesktop", {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "build.py",
        mimeType: "text/x-python",
        base64: Buffer.from('print("hello")', "utf8").toString("base64"),
      })),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "build.py", path: "D:/tmp/build.py" }}
      />,
    );

    expect(await screen.findByLabelText("build.py 代码")).toBeVisible();
    expect(document.querySelector(".document-preview-body")).toHaveClass(
      "is-code",
    );
    expect(document.querySelector(".document-preview-header")).toBeNull();
  });

  it("routes PPTX into the embedded editor without the retired outer zoom or watcher", async () => {
    const open = vi.fn(async () => ({
      id: "presentation-editor",
      fileId: "presentation-file",
      rendererId: "presentation-renderer",
      kind: "presentation" as const,
    }));
    vi.stubGlobal("catalystDesktop", {
      cataOffice: {
        open,
        show: vi.fn(),
        hide: vi.fn(),
        resize: vi.fn(),
        close: vi.fn(),
      },
      readFileBytes: vi.fn(),
    });
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "briefing.pptx", path: "D:/briefing.pptx" }}
      />,
    );

    await waitFor(() => expect(open).toHaveBeenCalledWith("D:/briefing.pptx"));
    expect(
      screen.queryByRole("textbox", { name: "缩放比例" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("local-html-webview")).not.toBeInTheDocument();
  });

  it("closes an editor whose open finishes after the preview unmounts", async () => {
    const opening = deferred<{
      id: string;
      fileId: string;
      rendererId: string;
      kind: "presentation";
    }>();
    const close = vi.fn(async () => true);
    vi.stubGlobal("catalystDesktop", {
      cataOffice: {
        open: vi.fn(() => opening.promise),
        show: vi.fn(),
        hide: vi.fn(),
        resize: vi.fn(),
        close,
      },
      readFileBytes: vi.fn(),
    });
    const view = render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "late.pptx", path: "D:/late.pptx" }}
      />,
    );

    view.unmount();
    expect(close).not.toHaveBeenCalled();
    await act(async () => {
      opening.resolve({
        id: "late-editor",
        fileId: "late-file",
        rendererId: "late-renderer",
        kind: "presentation",
      });
      await opening.promise;
    });
    await waitFor(() => expect(close).toHaveBeenCalledWith("late-editor"));
  });

  it("does not expose document zoom for an HTML WebView", async () => {
    render(
      <DocumentPreview
        onOpenWithDefault={vi.fn()}
        target={{ name: "site.html", path: "D:/site.html" }}
      />,
    );

    expect(await screen.findByTestId("local-html-webview")).not.toHaveAttribute(
      "data-zoom",
    );
    expect(
      screen.queryByRole("textbox", { name: "缩放比例" }),
    ).not.toBeInTheDocument();
  });
});

it("navigates an existing read-only Office view without opening or reading the file again", async () => {
  const open = vi.fn(async () => ({ id: "source-reader", readOnly: true }));
  const navigate = vi.fn(async () => true);
  const close = vi.fn();
  const readFileBytes = vi.fn();
  vi.stubGlobal("catalystDesktop", { cataOffice: { readOnlyPreviewV1: true, open, navigate, close, show: vi.fn(), hide: vi.fn(), resize: vi.fn() }, readFileBytes });
  const target = { path: "/capture/source.xlsx", name: "source.xlsx", evidence: { title: "Source", digest: "a".repeat(64), table: { sheet: "Sources", row: 2, column: 5 } } };
  const view = render(<DocumentPreview target={target} onOpenWithDefault={vi.fn()} />);
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  const host = document.querySelector(".cata-office-editor-preview");
  view.rerender(<DocumentPreview target={{ ...target, evidence: { ...target.evidence, table: { sheet: "Sources", row: 3, column: 4 } } }} onOpenWithDefault={vi.fn()} />);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("source-reader", { sheet: "Sources", row: 3, column: 4 }));
  expect(open).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  expect(readFileBytes).not.toHaveBeenCalled();
  expect(document.querySelector(".cata-office-editor-preview")).toBe(host);
});

it.each(["docx", "pptx"])("passes %s source excerpts through the existing Office navigation channel", async extension => {
  const open = vi.fn(async () => ({ id: "source-reader", readOnly: true }));
  const navigate = vi.fn(async () => true);
  vi.stubGlobal("catalystDesktop", { cataOffice: { readOnlyPreviewV1: true, open, navigate, close: vi.fn(), show: vi.fn(), hide: vi.fn(), resize: vi.fn() } });
  const target = { path: `/capture/source.${extension}`, name: `source.${extension}`, evidence: { title: "Source", digest: "a".repeat(64), page: 2, quote: "Email SLA 91.7%" } };
  const view = render(<DocumentPreview target={target} onOpenWithDefault={vi.fn()} />);
  await waitFor(() => expect(open).toHaveBeenCalledWith(target.path, expect.objectContaining({ anchor: { page: 2, quote: "Email SLA 91.7%" } })));
  view.rerender(<DocumentPreview target={{ ...target, evidence: { ...target.evidence, quote: "Sources and assumptions" } }} onOpenWithDefault={vi.fn()} />);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("source-reader", { page: 2, quote: "Sources and assumptions" }));
  expect(open).toHaveBeenCalledTimes(1);
});
