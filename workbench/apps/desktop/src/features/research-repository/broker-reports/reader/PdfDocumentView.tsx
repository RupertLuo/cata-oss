import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { PdfPageCanvas } from "./PdfPageCanvas";
import type { BrokerPdfDocument } from "./pdfjs";

export interface PdfReaderPosition {
  pageNumber: number;
  pageOffset: number;
}

export interface PdfDocumentViewHandle {
  restorePosition(): void;
  scrollToPage(pageNumber: number): void;
}

export const PdfDocumentView = forwardRef<PdfDocumentViewHandle, {
  document: BrokerPdfDocument;
  initialPosition?: PdfReaderPosition;
  onInitialPageFailed?(): void;
  onInitialPageRendered?(): void;
  onPositionChange(position: PdfReaderPosition): void;
}>(function PdfDocumentView({
  document,
  initialPosition,
  onInitialPageFailed,
  onInitialPageRendered,
  onPositionChange,
}, ref) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const pageElements = useRef(new Map<number, HTMLDivElement>());
  const initialPage = clampPage(initialPosition?.pageNumber ?? 1, document.numPages);

  const setPosition = (pageNumber: number, pageOffset: number) => {
    const viewport = viewportRef.current;
    const page = pageElements.current.get(clampPage(pageNumber, document.numPages));
    if (!viewport || !page) return;
    viewport.scrollTop = page.offsetTop + Math.max(0, pageOffset);
  };
  const scrollToPage = (pageNumber: number) => {
    const target = clampPage(pageNumber, document.numPages);
    setPosition(target, 0);
    onPositionChange({ pageNumber: target, pageOffset: 0 });
  };
  const restorePosition = () => {
    setPosition(initialPage, initialPosition?.pageOffset ?? 0);
  };

  useImperativeHandle(ref, () => ({ restorePosition, scrollToPage }));
  useLayoutEffect(restorePosition, [document, initialPage, initialPosition?.pageOffset]);

  const reportPosition = () => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let currentPage = 1;
    let currentTop = 0;
    for (const [pageNumber, element] of pageElements.current) {
      if (element.offsetTop <= viewport.scrollTop + 1 && element.offsetTop >= currentTop) {
        currentPage = pageNumber;
        currentTop = element.offsetTop;
      }
    }
    onPositionChange({
      pageNumber: currentPage,
      pageOffset: Math.max(0, viewport.scrollTop - currentTop),
    });
  };

  return (
    <div
      aria-label="PDF 连续阅读"
      className="broker-report-reader-content"
      data-testid="pdf-document-viewport"
      onScroll={reportPosition}
      ref={viewportRef}
    >
      {Array.from({ length: document.numPages }, (_, index) => {
        const pageNumber = index + 1;
        return (
          <PdfPageSlot
            document={document}
            initiallyNear={pageNumber === initialPage}
            key={pageNumber}
            onFailed={pageNumber === initialPage ? onInitialPageFailed : undefined}
            onRendered={pageNumber === initialPage ? onInitialPageRendered : undefined}
            pageNumber={pageNumber}
            ref={(element) => {
              if (element) pageElements.current.set(pageNumber, element);
              else pageElements.current.delete(pageNumber);
            }}
          />
        );
      })}
    </div>
  );
});

const PdfPageSlot = forwardRef<HTMLDivElement, {
  document: BrokerPdfDocument;
  initiallyNear: boolean;
  onFailed?(): void;
  onRendered?(): void;
  pageNumber: number;
}>(function PdfPageSlot({
  document,
  initiallyNear,
  onFailed,
  onRendered,
  pageNumber,
}, ref) {
  const localRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(initiallyNear);
  useEffect(() => {
    const element = localRef.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setNearViewport(entry.isIntersecting),
      { root: element.parentElement, rootMargin: "1200px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className="broker-report-pdf-page-slot"
      data-page-number={pageNumber}
      data-testid="pdf-page-slot"
      ref={(element) => {
        localRef.current = element;
        if (typeof ref === "function") ref(element);
        else if (ref) ref.current = element;
      }}
    >
      {nearViewport ? (
        <PdfPageCanvas
          document={document}
          onFailed={onFailed}
          onRendered={onRendered}
          pageNumber={pageNumber}
        />
      ) : (
        <span aria-label={`PDF 第 ${pageNumber} 页等待渲染`} />
      )}
    </div>
  );
});

function clampPage(pageNumber: number, pageCount: number): number {
  return Math.min(Math.max(1, pageNumber), Math.max(1, pageCount));
}
