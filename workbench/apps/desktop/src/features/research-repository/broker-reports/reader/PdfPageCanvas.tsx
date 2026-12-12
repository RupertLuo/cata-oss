import { useEffect, useRef, useState } from "react";

import { recordFailure } from "../../../../platform/error-diagnostics";
import { boundedPdfOutputScale, boundedPdfScale } from "../../../preview/pdf-canvas-budget";
import type { PDFPageProxy } from "pdfjs-dist";
import type { BrokerPdfDocument } from "./pdfjs";

export function PdfPageCanvas({
  document,
  onFailed,
  onRendered,
  pageNumber,
}: {
  document: BrokerPdfDocument;
  onFailed?(): void;
  onRendered?(): void;
  pageNumber: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const textContainer = textLayerRef.current;
    if (!canvas || !textContainer) return;
    let active = true;
    let page: PDFPageProxy | null = null;
    let renderTask: { cancel(): void; promise: Promise<void> } | null = null;
    let textLayer: { cancel(): void } | null = null;
    setFailed(false);
    textContainer.replaceChildren();
    void document.getPage(pageNumber).then(async (loadedPage) => {
      page = loadedPage;
      if (!active) {
        loadedPage.cleanup();
        return;
      }
      const base = loadedPage.getViewport({ scale: 1 });
      const available = canvas.parentElement?.parentElement?.clientWidth ?? 0;
      const requestedScale = available > 0
        ? Math.min(2, Math.max(0.5, (available - 32) / base.width))
        : 1;
      const scale = boundedPdfScale({
        width: base.width,
        height: base.height,
        requestedScale,
      });
      const viewport = loadedPage.getViewport({ scale });
      const outputScale = boundedPdfOutputScale({
        desiredScale: window.devicePixelRatio || 1,
        width: viewport.width,
        height: viewport.height,
      });
      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("pdf_canvas_unavailable");
      renderTask = loadedPage.render({
        canvas,
        canvasContext: context,
        viewport,
        transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
      });
      const { TextLayer } = await import("pdfjs-dist");
      if (!active) return;
      textContainer.style.width = `${Math.floor(viewport.width)}px`;
      textContainer.style.height = `${Math.floor(viewport.height)}px`;
      textContainer.style.setProperty("--scale-factor", String(viewport.scale));
      textContainer.style.setProperty(
        "--user-unit",
        String((loadedPage as { userUnit?: number }).userUnit || 1),
      );
      const layer = new TextLayer({
        textContentSource: loadedPage.streamTextContent(),
        container: textContainer,
        viewport,
      });
      textLayer = layer;
      await Promise.all([renderTask.promise, layer.render()]);
      if (active) onRendered?.();
    }).catch((error) => {
      if (!active) return;
      recordFailure("broker-report.pdf.page-render", error);
      setFailed(true);
      onFailed?.();
    });
    return () => {
      active = false;
      renderTask?.cancel();
      textLayer?.cancel();
      page?.cleanup();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [document, onFailed, onRendered, pageNumber]);

  return (
    <div className="broker-report-pdf-page">
      {failed ? <p role="alert">本页渲染失败</p> : null}
      <div className="broker-report-pdf-surface">
        <canvas aria-label={`PDF 第 ${pageNumber} 页`} ref={canvasRef} />
        <div className="textLayer" ref={textLayerRef} />
      </div>
    </div>
  );
}
