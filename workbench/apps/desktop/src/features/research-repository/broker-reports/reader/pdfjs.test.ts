import { beforeEach, expect, it, vi } from "vitest";

const getDocument = vi.fn(() => ({ promise: Promise.resolve({}) }));
const globalWorkerOptions: { workerSrc?: string } = {};
const rangeTransports: FakePdfDataRangeTransport[] = [];

class FakePdfDataRangeTransport {
  abort = vi.fn();
  onDataRange = vi.fn();
  requestDataRange = vi.fn();
  transportReady = vi.fn();

  constructor(
    readonly length: number,
    readonly initialData: Uint8Array,
  ) {
    rangeTransports.push(this);
  }
}

vi.mock("pdfjs-dist", () => ({
  getDocument,
  GlobalWorkerOptions: globalWorkerOptions,
  PDFDataRangeTransport: FakePdfDataRangeTransport,
}));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: "/assets/pdf.worker.min.mjs",
}));

beforeEach(() => {
  getDocument.mockClear();
  getDocument.mockImplementation(() => ({ promise: Promise.resolve({}) }));
  rangeTransports.length = 0;
});

it("configures the PDF.js worker and authenticated Range source", async () => {
  const { loadBrokerReportPdf } = await import("./pdfjs");
  const source = {
    url: "http://127.0.0.1:43123/v1/reports/r-1/content",
    httpHeaders: { Authorization: "Bearer private-capability" },
  };

  await loadBrokerReportPdf(source);

  expect(globalWorkerOptions.workerSrc).toBe("/assets/pdf.worker.min.mjs");
  expect(getDocument).toHaveBeenCalledWith({
    ...source,
    rangeChunkSize: 1_048_576,
    disableRange: false,
    disableStream: false,
    disableAutoFetch: true,
  });
});

it("bridges stdio into PDFDataRangeTransport with bounded ranges", async () => {
  const { loadBrokerReportPdf } = await import("./pdfjs");
  const loadRange = vi.fn(async (begin: number) => ({
    begin,
    data: new Uint8Array([begin === 0 ? 1 : 2]),
    total: 2_000_000,
  }));

  await loadBrokerReportPdf({
    id: "content#stdio",
    url: "",
    httpHeaders: { Authorization: "" },
    loadRange,
  });

  const transport = rangeTransports[0];
  expect(loadRange).toHaveBeenNthCalledWith(1, 0, 1_048_576, expect.any(AbortSignal));
  expect(transport.length).toBe(2_000_000);
  expect(transport.initialData).toEqual(new Uint8Array([1]));
  expect(getDocument).toHaveBeenCalledWith({
    range: transport,
    rangeChunkSize: 1_048_576,
    disableStream: true,
    disableAutoFetch: true,
  });

  transport.requestDataRange(1_048_576, 3_000_000);
  await vi.waitFor(() => {
    expect(loadRange).toHaveBeenNthCalledWith(
      2,
      1_048_576,
      2_097_152,
      expect.any(AbortSignal),
    );
    expect(transport.onDataRange).toHaveBeenCalledWith(1_048_576, new Uint8Array([2]));
  });
});

it("settles the loading task when a later stdio range fails", async () => {
  const { loadBrokerReportPdf } = await import("./pdfjs");
  const failure = new Error("range failed");
  const never = new Promise<never>(() => {});
  const destroy = vi.fn();
  getDocument.mockReturnValueOnce({ promise: never, destroy } as never);
  const loadRange = vi.fn()
    .mockResolvedValueOnce({ begin: 0, data: new Uint8Array([1]), total: 2_000_000 })
    .mockRejectedValueOnce(failure);
  const task = await loadBrokerReportPdf({
    id: "content#stdio",
    url: "",
    httpHeaders: { Authorization: "" },
    loadRange,
  });

  rangeTransports[0].requestDataRange(1_048_576, 2_000_000);

  await expect(task.promise).rejects.toBe(failure);
  expect(destroy).toHaveBeenCalledOnce();
});

it("aborts and settles the initial stdio range", async () => {
  const { loadBrokerReportPdf } = await import("./pdfjs");
  const abort = new AbortController();
  const loadRange = vi.fn((_begin: number, _end: number, signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
  const loading = loadBrokerReportPdf({
    id: "content#stdio",
    url: "",
    httpHeaders: { Authorization: "" },
    loadRange,
  }, undefined, abort.signal);

  abort.abort(new Error("cancelled"));

  await expect(loading).rejects.toThrow("cancelled");
  expect(getDocument).not.toHaveBeenCalled();
});

it("reports load progress through the loading task", async () => {
  const { loadBrokerReportPdf } = await import("./pdfjs");
  const source = {
    url: "http://127.0.0.1:43123/v1/reports/r-1/content",
    httpHeaders: { Authorization: "Bearer private-capability" },
  };
  const onProgress = vi.fn();

  const task = await loadBrokerReportPdf(source, onProgress) as unknown as {
    onProgress?: (progress: { loaded: number; total: number }) => void;
  };
  task.onProgress?.({ loaded: 512, total: 1024 });

  expect(onProgress).toHaveBeenCalledWith({ loaded: 512, total: 1024 });
});
