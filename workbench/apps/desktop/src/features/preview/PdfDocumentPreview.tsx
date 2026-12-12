// Boundary: owns the bounded PDF.js document, page-render, canvas, and observer lifecycle.

import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Maximize2, RotateCcw, RotateCw, ZoomIn, ZoomOut } from "lucide-react";

import { recordBestEffortFailure } from "../../platform/error-diagnostics";
import { pdfQuoteBoxes, type PdfTextItem } from "./pdf-evidence";
import type { FilePreviewTarget } from "./preview-format";
import {
  boundedPdfOutputScale,
  PDF_MAX_CANVAS_AREA_BYTES,
  PDF_MAX_IMAGE_PIXELS,
} from "./pdf-canvas-budget";
import {
  formatPreviewZoomPercent,
  parsePreviewZoomPercent,
} from "./preview-zoom";

const BASE_RENDER_SCALE = 1.5;
const MAX_RENDERED_PAGES = 8;
// Up to eight cached canvases share a 128 MiB RGBA budget, independent of zoom/DPR.
const MAX_PAGE_CANVAS_PIXELS = (128 * 1024 * 1024) / 4 / MAX_RENDERED_PAGES;

type PageState = {
  error: boolean;
  height: number;
  pageNumber: number;
  visible: boolean;
  width: number;
};

export interface PdfDocumentPreviewProps {
  evidence?: FilePreviewTarget["evidence"];
  locationRevision?: number;
  bytes: Uint8Array;
  onDocumentFailure(error: unknown): void;
  onFitWidth?(): void;
  onLayoutReady?(): void;
  onZoomChange?(zoom: number): void;
  scrollRoot: RefObject<HTMLDivElement | null>;
  toolbarHost?: HTMLElement | null;
  zoom: number;
}

type RenderTask = {
  cancel(): void;
  promise: Promise<unknown>;
};

type RenderedPage = {
  page?: Awaited<ReturnType<PdfDocument["getPage"]>>;
  viewport?: { width: number; height: number; transform?: number[] };
  painted?: boolean;
  text?: Promise<PdfTextItem[]>;
  highlights?: HTMLElement[];
  canvas: HTMLCanvasElement | null;
  disposed: boolean;
  renderTask: RenderTask | null;
  rotation: number;
  zoom: number;
};

type PdfDocument = {
  getPage(pageNumber: number): Promise<{
    getTextContent?(): Promise<{ items: unknown[] }>;
    getViewport(options: { rotation?: number; scale: number }): {
      height: number;
      width: number;
      transform?: number[];
    };
    render(options: {
      canvas: HTMLCanvasElement;
      canvasContext: CanvasRenderingContext2D;
      viewport: { height: number; width: number };
      transform?: number[];
    }): RenderTask;
  }>;
  numPages: number;
};

type LoadingTask = {
  destroy(): Promise<void> | void;
  promise: Promise<PdfDocument>;
};

function disposeRenderedPage(rendered: RenderedPage) {
  rendered.highlights?.forEach((mark) => mark.remove());
  rendered.disposed = true;
  rendered.renderTask?.cancel();
  if (rendered.canvas) {
    rendered.canvas.width = 0;
    rendered.canvas.height = 0;
    rendered.canvas.remove();
  }
}

export function PdfDocumentPreview({
  bytes,
  evidence,
  locationRevision,
  onDocumentFailure,
  onFitWidth = () => undefined,
  onLayoutReady,
  onZoomChange = () => undefined,
  scrollRoot,
  toolbarHost,
  zoom,
}: PdfDocumentPreviewProps) {
  const [pages, setPages] = useState<PageState[]>([]);
  const [quoteStatus, setQuoteStatus] = useState<
    "pending" | "matched" | "unmatched"
  >("pending");
  const [currentPage, setCurrentPage] = useState(1);
  const [pageDraft, setPageDraft] = useState("1");
  const [rotation, setRotation] = useState(0);
  const [zoomDraft, setZoomDraft] = useState(() =>
    formatPreviewZoomPercent(zoom),
  );
  const [documentVersion, setDocumentVersion] = useState(0);
  const documentRef = useRef<PdfDocument | null>(null);
  const hostsRef = useRef(new Map<number, HTMLDivElement>());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const recentlyVisibleRef = useRef<number[]>([]);
  const renderedRef = useRef(new Map<number, RenderedPage>());
  const failedPagesRef = useRef(new Set<number>());
  const onDocumentFailureRef = useRef(onDocumentFailure);
  const onLayoutReadyRef = useRef(onLayoutReady);
  const previousZoomRef = useRef(zoom);
  const previousRotationRef = useRef(rotation);
  const zoomRef = useRef(zoom);
  const rotationRef = useRef(rotation);
  const [paintVersion, setPaintVersion] = useState(0);
  const pendingEvidenceScrollRef = useRef(true);
  const evidenceScrollFrameRef = useRef(0);
  onDocumentFailureRef.current = onDocumentFailure;
  onLayoutReadyRef.current = onLayoutReady;
  zoomRef.current = zoom;
  rotationRef.current = rotation;

  useEffect(() => setZoomDraft(formatPreviewZoomPercent(zoom)), [zoom]);

  const scrollToPage = useCallback(
    (pageNumber: number) => {
      const root = scrollRoot.current;
      const page = hostsRef.current.get(pageNumber)?.parentElement;
      if (!root || !page) return;
      const toolbar = root.querySelector(".document-preview-pdf-toolbar");
      const inset =
        (toolbar?.getBoundingClientRect().height ?? (toolbarHost ? 0 : 40)) +
        12;
      root.scrollTop +=
        page.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        inset;
      setCurrentPage(pageNumber);
      setPageDraft(String(pageNumber));
    },
    [scrollRoot, toolbarHost],
  );

  useEffect(() => {
    pendingEvidenceScrollRef.current = true;
    return () => cancelAnimationFrame(evidenceScrollFrameRef.current);
  }, [bytes, evidence?.page, evidence?.quote, locationRevision]);

  useEffect(() => {
    setCurrentPage(1);
    setPageDraft("1");
    setRotation(0);
  }, [bytes]);

  const disposeAllPages = useCallback(() => {
    for (const rendered of renderedRef.current.values())
      disposeRenderedPage(rendered);
    renderedRef.current.clear();
    failedPagesRef.current.clear();
  }, []);


  useEffect(() => {
    const page = evidence?.page;
    if (!page || page > pages.length) return;
    setPages((current) =>
      current.map((item) =>
        item.pageNumber === page ? { ...item, visible: true } : item,
      ),
    );
  }, [evidence?.page, pages.length]);

  useEffect(() => {
    let disposed = false;
    let failureReported = false;
    let loadingTask: LoadingTask | null = null;
    let pdfDocument: PdfDocument | null = null;

    observerRef.current?.disconnect();
    observerRef.current = null;
    disposeAllPages();
    documentRef.current = null;
    recentlyVisibleRef.current = [];
    setPages([]);

    void (async () => {
      try {
        const [pdfjs, workerModule] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        if (disposed) return;
        pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;
        loadingTask = pdfjs.getDocument({
          data: bytes,
          maxImageSize: PDF_MAX_IMAGE_PIXELS,
          canvasMaxAreaInBytes: PDF_MAX_CANVAS_AREA_BYTES,
        }) as unknown as LoadingTask;
        pdfDocument = await loadingTask.promise;
        if (disposed) return;

        const firstPage = await pdfDocument.getPage(1);
        if (disposed) return;
        const viewport = firstPage.getViewport({
          rotation: rotationRef.current,
          scale: BASE_RENDER_SCALE * zoomRef.current,
        });
        documentRef.current = pdfDocument;
        setPages(
          Array.from({ length: pdfDocument.numPages }, (_, index) => ({
            error: false,
            height: viewport.height,
            pageNumber: index + 1,
            visible: false,
            width: viewport.width,
          })),
        );
        setDocumentVersion((current) => current + 1);
      } catch (error) {
        // error-policy: best-effort PDF load diagnostics accompany the caller-visible preview failure
        recordBestEffortFailure("preview.pdf.load", error);
        if (!disposed && !failureReported) {
          failureReported = true;
          onDocumentFailureRef.current(error);
        }
      }
    })();

    return () => {
      disposed = true;
      observerRef.current?.disconnect();
      observerRef.current = null;
      disposeAllPages();
      documentRef.current = null;
      void loadingTask?.destroy();
    };
  }, [bytes, disposeAllPages]);

  useEffect(() => {
    if (pages.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visibility = new Map<number, boolean>();
        const retries = new Set<number>();
        for (const entry of entries) {
          const pageNumber = Number(
            (entry.target as HTMLElement).dataset.pageNumber,
          );
          if (!Number.isInteger(pageNumber)) continue;
          visibility.set(pageNumber, entry.isIntersecting);
          if (entry.isIntersecting) {
            if (failedPagesRef.current.delete(pageNumber))
              retries.add(pageNumber);
            recentlyVisibleRef.current = [
              pageNumber,
              ...recentlyVisibleRef.current.filter(
                (recent) => recent !== pageNumber,
              ),
            ];
          }
        }
        setPages((current) =>
          current.map((page) =>
            visibility.has(page.pageNumber)
              ? {
                  ...page,
                  error: retries.has(page.pageNumber) ? false : page.error,
                  visible: visibility.get(page.pageNumber) ?? false,
                }
              : page,
          ),
        );
      },
      {
        root: scrollRoot.current,
        rootMargin: "100% 0px",
      },
    );
    observerRef.current = observer;
    for (const host of hostsRef.current.values()) {
      const placeholder = host.parentElement;
      if (placeholder) observer.observe(placeholder);
    }
    return () => {
      observer.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
    };
  }, [documentVersion, pages.length, scrollRoot]);

  // Prefetch visibility includes a full viewport outside the scroll area. It must
  // not determine the page counter shown to the user.
  useEffect(() => {
    const root = scrollRoot.current;
    if (!root || !pages.length) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bounds = root.getBoundingClientRect();
        if (!bounds.height) return;
        let bestPage = 0,
          bestOverlap = 0;
        for (const [number, host] of hostsRef.current) {
          const rect = host.parentElement?.getBoundingClientRect();
          if (!rect) continue;
          const overlap =
            Math.min(rect.bottom, bounds.bottom) -
            Math.max(rect.top, bounds.top + (toolbarHost ? 0 : 40));
          if (overlap > bestOverlap) {
            bestPage = number;
            bestOverlap = overlap;
          }
        }
        if (bestPage) {
          setCurrentPage(bestPage);
          setPageDraft(String(bestPage));
        }
      });
    };
    root.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      root.removeEventListener("scroll", update);
      cancelAnimationFrame(frame);
    };
  }, [pages.length, scrollRoot, zoom, rotation, toolbarHost]);

  useEffect(() => {
    if (pages.length === 0) return;
    onLayoutReadyRef.current?.();
  }, [documentVersion, pages.length]);

  useEffect(() => {
    const previousZoom = previousZoomRef.current;
    previousZoomRef.current = zoom;
    if (previousZoom === zoom) return;
    const factor = zoom / previousZoom;
    setPages((current) =>
      current.map((page) => ({
        ...page,
        height: page.height * factor,
        width: page.width * factor,
      })),
    );
  }, [zoom]);

  useEffect(() => {
    const previousRotation = previousRotationRef.current;
    previousRotationRef.current = rotation;
    if (previousRotation === rotation) return;
    disposeAllPages();
    const swapsDimensions = Math.abs(rotation - previousRotation) % 180 === 90;
    setPages((current) =>
      current.map((page) =>
        swapsDimensions
          ? { ...page, height: page.width, width: page.height }
          : page,
      ),
    );
  }, [disposeAllPages, rotation]);

  useEffect(() => {
    const pdfDocument = documentRef.current;
    if (!pdfDocument) return;
    const visible = pages
      .filter((page) => page.visible)
      .map((page) => page.pageNumber);
    const visibleSet = new Set(visible);
    const retained = [
      ...visible,
      ...recentlyVisibleRef.current.filter(
        (pageNumber) => !visibleSet.has(pageNumber),
      ),
    ].slice(0, MAX_RENDERED_PAGES);
    const retainedSet = new Set(retained);

    for (const [pageNumber, rendered] of renderedRef.current) {
      if (
        !retainedSet.has(pageNumber) ||
        rendered.rotation !== rotation ||
        rendered.zoom !== zoom
      ) {
        disposeRenderedPage(rendered);
        renderedRef.current.delete(pageNumber);
      }
    }

    for (const pageNumber of retained) {
      if (
        failedPagesRef.current.has(pageNumber) ||
        renderedRef.current.has(pageNumber)
      )
        continue;
      const rendered: RenderedPage = {
        canvas: null,
        disposed: false,
        renderTask: null,
        rotation,
        zoom,
      };
      renderedRef.current.set(pageNumber, rendered);
      void (async () => {
        try {
          const page = await pdfDocument.getPage(pageNumber);
          if (rendered.disposed || documentRef.current !== pdfDocument) return;
          const viewport = page.getViewport({
            rotation,
            scale: BASE_RENDER_SCALE * zoom,
          });
          const canvas = document.createElement("canvas");
          const outputScale = boundedPdfOutputScale({
            width: viewport.width,
            height: viewport.height,
            desiredScale: window.devicePixelRatio || 1,
            maxPixels: MAX_PAGE_CANVAS_PIXELS,
          });
          canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
          canvas.height = Math.max(
            1,
            Math.floor(viewport.height * outputScale),
          );
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          const context = canvas.getContext("2d");
          const host = hostsRef.current.get(pageNumber);
          if (!host || rendered.disposed) {
            canvas.width = 0;
            canvas.height = 0;
            return;
          }
          if (!context) {
            canvas.width = 0;
            canvas.height = 0;
            rendered.disposed = true;
            if (renderedRef.current.get(pageNumber) === rendered) {
              renderedRef.current.delete(pageNumber);
            }
            failedPagesRef.current.add(pageNumber);
            setPages((current) =>
              current.map((currentPage) =>
                currentPage.pageNumber === pageNumber
                  ? { ...currentPage, error: true }
                  : currentPage,
              ),
            );
            return;
          }
          rendered.canvas = canvas;
          host.replaceChildren(canvas);
          setPages((current) =>
            current.map((currentPage) =>
              currentPage.pageNumber === pageNumber
                ? {
                    ...currentPage,
                    error: false,
                    height: viewport.height,
                    width: viewport.width,
                  }
                : currentPage,
            ),
          );
          rendered.renderTask = page.render({
            canvas,
            canvasContext: context,
            viewport,
            transform:
              outputScale === 1
                ? undefined
                : [outputScale, 0, 0, outputScale, 0, 0],
          });
          await rendered.renderTask.promise;
          if (rendered.disposed || documentRef.current !== pdfDocument) return;
          rendered.page = page;
          rendered.viewport = viewport;
          rendered.painted = true;
          setPaintVersion(value => value + 1);
        } catch (_error) {
          if (rendered.disposed || documentRef.current !== pdfDocument) return;
          // error-policy: best-effort page diagnostics accompany the visible page error state
          recordBestEffortFailure("preview.pdf.page-render", _error);
          setPages((current) =>
            current.map((currentPage) =>
              currentPage.pageNumber === pageNumber
                ? { ...currentPage, error: true }
                : currentPage,
            ),
          );
        }
      })();
    }
  }, [documentVersion, pages, rotation, zoom]);

  // Citations update an overlay over the retained canvas. They never reopen the PDF or repaint
  // already-rendered pages; text is extracted only on demand and evicted with that page.
  useEffect(() => {
    let cancelled = false;
    for (const rendered of renderedRef.current.values()) {
      rendered.highlights?.forEach(mark => mark.remove());
      rendered.highlights = [];
    }
    setQuoteStatus("pending");
    const pageNumber = evidence?.page;
    if (!pageNumber) return;
    const rendered = renderedRef.current.get(pageNumber);
    const host = hostsRef.current.get(pageNumber);
    if (!rendered?.painted || rendered.disposed || !rendered.page || !rendered.viewport || !host) return;
    const viewport = rendered.viewport;
    void (async () => {
      if (evidence.quote) {
        rendered.text ??= Promise.resolve(rendered.page!.getTextContent?.()).then(text =>
          (text?.items ?? []).filter((item): item is PdfTextItem => Boolean(
            item && typeof item === "object" && "str" in item && typeof item.str === "string"
            && "transform" in item && Array.isArray(item.transform) && "width" in item && "height" in item,
          )),
        );
        const items = await rendered.text;
        if (cancelled || rendered.disposed) return;
        const boxes = viewport.transform ? pdfQuoteBoxes(items, evidence.quote, viewport.transform) : [];
        rendered.highlights = boxes.map(box => {
          const mark = document.createElement("mark");
          mark.className = "pdf-evidence-highlight";
          mark.setAttribute("aria-label", "引用匹配文字");
          Object.assign(mark.style, {
            left: `${box.left / viewport.width * 100}%`, top: `${box.top / viewport.height * 100}%`,
            width: `${box.width / viewport.width * 100}%`, height: `${box.height / viewport.height * 100}%`,
          });
          host.append(mark);
          return mark;
        });
        setQuoteStatus(boxes.length ? "matched" : "unmatched");
      }
      if (pendingEvidenceScrollRef.current) {
        cancelAnimationFrame(evidenceScrollFrameRef.current);
        evidenceScrollFrameRef.current = requestAnimationFrame(() => {
          evidenceScrollFrameRef.current = requestAnimationFrame(() => {
            if (cancelled || rendered.disposed || !pendingEvidenceScrollRef.current || rendered.zoom !== zoomRef.current) return;
            scrollToPage(pageNumber);
            pendingEvidenceScrollRef.current = false;
          });
        });
      }
    })().catch(() => { if (!cancelled && !rendered.disposed) setQuoteStatus("unmatched"); });
    return () => { cancelled = true; cancelAnimationFrame(evidenceScrollFrameRef.current); };
  }, [evidence?.page, evidence?.quote, locationRevision, paintVersion, zoom, rotation, scrollToPage]);


  const registerHost = useCallback(
    (pageNumber: number) => (host: HTMLDivElement | null) => {
      if (host) hostsRef.current.set(pageNumber, host);
      else hostsRef.current.delete(pageNumber);
    },
    [],
  );

  const goToPage = (value: string) => {
    const parsed = Number.parseInt(value, 10);
    const pageNumber = Math.min(
      pages.length,
      Math.max(1, Number.isFinite(parsed) ? parsed : currentPage),
    );
    pendingEvidenceScrollRef.current = false;
    scrollToPage(pageNumber);
  };

  const commitZoom = () => {
    const parsed = parsePreviewZoomPercent(zoomDraft);
    if (parsed === null) {
      setZoomDraft(formatPreviewZoomPercent(zoom));
      return;
    }
    onZoomChange(parsed);
  };

  const placeToolbar = (toolbar: ReactNode) =>
    toolbarHost ? createPortal(toolbar, toolbarHost) : toolbar;

  return (
    <div className="document-preview-pdf">
      {evidence ? (
        <p className="pdf-evidence-status" role="status">
          {!evidence.page
            ? "引用未提供页码，已打开原文。"
            : pages.length && evidence.page > pages.length
              ? "引用页码超出文档范围，已打开原文。"
              : !evidence.quote
                ? `已定位第 ${evidence.page} 页。`
                : quoteStatus === "matched"
                  ? `已定位第 ${evidence.page} 页并高亮匹配文字。`
                  : quoteStatus === "unmatched"
                    ? `已打开第 ${evidence.page} 页，未匹配到引用片段。`
                    : "正在定位引用片段…"}
        </p>
      ) : null}
      {pages.length > 0
        ? placeToolbar(
            <div
              aria-label="PDF 阅读工具"
              className="document-preview-pdf-toolbar"
              onPointerDown={(event) => event.stopPropagation()}
              role="toolbar"
            >
              <button
                aria-label="缩小"
                onClick={() => onZoomChange(zoom - 0.1)}
                type="button"
              >
                <ZoomOut aria-hidden="true" size={16} />
              </button>
              <input
                aria-label="缩放比例"
                className="document-preview-pdf-zoom-input"
                inputMode="numeric"
                onBlur={commitZoom}
                onChange={(event) => setZoomDraft(event.currentTarget.value)}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setZoomDraft(formatPreviewZoomPercent(zoom));
                    event.currentTarget.blur();
                  }
                }}
                spellCheck={false}
                value={zoomDraft}
              />
              <button
                aria-label="放大"
                onClick={() => onZoomChange(zoom + 0.1)}
                type="button"
              >
                <ZoomIn aria-hidden="true" size={16} />
              </button>
              <button aria-label="适应宽度" onClick={onFitWidth} type="button">
                <Maximize2 aria-hidden="true" size={16} />
              </button>
              <span
                className="document-preview-pdf-separator"
                aria-hidden="true"
              />
              <input
                aria-label="PDF 页码"
                className="document-preview-pdf-page-input"
                inputMode="numeric"
                onBlur={(event) => goToPage(event.currentTarget.value)}
                onChange={(event) => setPageDraft(event.currentTarget.value)}
                onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    setPageDraft(String(currentPage));
                    event.currentTarget.blur();
                  }
                }}
                spellCheck={false}
                value={pageDraft}
              />
              <span aria-label={`共 ${pages.length} 页`}>/ {pages.length}</span>
              <button
                aria-label="向左旋转"
                onClick={() => setRotation((current) => (current + 270) % 360)}
                type="button"
              >
                <RotateCcw aria-hidden="true" size={16} />
              </button>
              <button
                aria-label="向右旋转"
                onClick={() => setRotation((current) => (current + 90) % 360)}
                type="button"
              >
                <RotateCw aria-hidden="true" size={16} />
              </button>
            </div>,
          )
        : null}
      {pages.map((page) => (
        <div
          aria-label={`PDF 第 ${page.pageNumber} 页`}
          className="document-preview-pdf-placeholder"
          data-page-number={page.pageNumber}
          data-testid="pdf-page-placeholder"
          key={page.pageNumber}
          style={
            {
              "--pdf-page-width": `${page.width}px`,
              aspectRatio: `${page.width} / ${page.height}`,
            } as CSSProperties
          }
        >
          {page.error ? (
            <p role="alert">第 {page.pageNumber} 页无法渲染</p>
          ) : null}
          <div
            className="document-preview-pdf-canvas-host"
            ref={registerHost(page.pageNumber)}
          />
        </div>
      ))}
    </div>
  );
}
