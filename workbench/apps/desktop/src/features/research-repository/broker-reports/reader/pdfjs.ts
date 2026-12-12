import type { PDFPageProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

import type { BrokerReportPdfSource } from "../../../../local-backend/research-repository/broker-reports/contracts";
import { recordBestEffortFailure } from "../../../../platform/error-diagnostics";

export interface BrokerPdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PDFPageProxy>;
}

export interface BrokerPdfLoadingTask {
  promise: Promise<BrokerPdfDocument>;
  destroy(): Promise<void> | void;
}

export interface BrokerPdfLoadProgress {
  loaded: number;
  total: number;
}

export async function loadBrokerReportPdf(
  source: BrokerReportPdfSource,
  onProgress?: (progress: BrokerPdfLoadProgress) => void,
  signal?: AbortSignal,
): Promise<BrokerPdfLoadingTask> {
  signal?.throwIfAborted();
  const { getDocument, GlobalWorkerOptions, PDFDataRangeTransport } = await import("pdfjs-dist");
  GlobalWorkerOptions.workerSrc = workerUrl;
  if (!source.loadRange) {
    const task = getDocument({
      url: source.url,
      httpHeaders: source.httpHeaders,
      // High-latency links pay per round trip, not per byte: a 1 MiB range
      // costs the same as 64 KiB through a slow proxy, so larger chunks cut
      // a 25 MB report from ~400 requests to ~25.
      rangeChunkSize: 1_048_576,
      disableRange: false,
      disableStream: false,
      disableAutoFetch: true,
    });
    if (onProgress) task.onProgress = onProgress;
    return task;
  }

  const controllers = new Set<AbortController>();
  const fetchRange = async (begin: number, end: number) => {
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    controllers.add(controller);
    try {
      controller.signal.throwIfAborted();
      return await source.loadRange!(begin, Math.min(end, begin + PDF_RANGE_BYTES), controller.signal);
    } finally {
      signal?.removeEventListener("abort", abort);
      controllers.delete(controller);
    }
  };
  const initial = await fetchRange(0, PDF_RANGE_BYTES);
  const rangeTransport = new PDFDataRangeTransport(initial.total, initial.data);
  let rejectRangeFailure!: (error: unknown) => void;
  const rangeFailure = new Promise<never>((_, reject) => { rejectRangeFailure = reject; });
  let failed = false;
  let task: ReturnType<typeof getDocument>;

  rangeTransport.requestDataRange = (begin, end) => {
    const loading = fetchRange(begin, end).then((range) => {
      if (range.total !== initial.total) throw new Error("broker_report_pdf_length_changed");
      rangeTransport.onDataRange(range.begin, range.data);
    });
    void Promise.allSettled([loading]).then(([outcome]) => {
      if (outcome.status === "rejected" && !failed) {
        failed = true;
        rejectRangeFailure(outcome.reason);
        const destroying = (async () => task.destroy())();
        void Promise.allSettled([destroying]).then(([destroyOutcome]) => {
          if (destroyOutcome.status === "rejected") {
            // error-policy: best-effort PDF cleanup cannot replace the propagated range failure
            recordBestEffortFailure("broker-report.pdf.range-destroy", destroyOutcome.reason);
          }
        });
      }
    });
  };
  rangeTransport.abort = () => {
    for (const controller of controllers) controller.abort();
    controllers.clear();
  };
  task = getDocument({
    range: rangeTransport,
    disableStream: true,
    disableAutoFetch: true,
    rangeChunkSize: PDF_RANGE_BYTES,
  });
  if (onProgress) task.onProgress = onProgress;
  return {
    promise: Promise.race([task.promise, rangeFailure]),
    destroy: () => {
      rangeTransport.abort();
      return task.destroy();
    },
  };
}

const PDF_RANGE_BYTES = 1_048_576;
