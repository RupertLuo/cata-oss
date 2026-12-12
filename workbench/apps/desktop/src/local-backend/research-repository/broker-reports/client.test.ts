import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "../../client/bootstrap";
import {
  createLocalApiClient,
  LocalApiError,
  type FetchLike,
} from "../../local-api-client";

const ID = `rh_${"a".repeat(64)}`;
const VERSION = `cv_${"b".repeat(64)}`;
const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

const report = {
  id: ID,
  title: "半导体行业深度",
  reportDate: "20260719",
  institution: "示例证券",
  author: "研究员",
  reportType: "行业研究",
  tsCode: "000001.SZ",
  securityName: "示例公司",
  industryName: "半导体",
  sizeBytes: 1024,
  contentVersion: VERSION,
  readAtMs: null,
  lastReadAtMs: null,
  downloadState: "notDownloaded",
} as const;
const page = { data: [report], nextCursor: "next", source: "cloud" } as const;

describe("broker reports Local API client", () => {
  it("decodes the exact public resource and rejects private or malformed fields", async () => {
    const fetch = vi.fn<FetchLike>()
      .mockResolvedValueOnce(jsonResponse(page))
      .mockResolvedValueOnce(jsonResponse({
        ...page,
        data: [{ ...report, objectKey: "must-not-cross-local-api" }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        ...page,
        data: [{ ...report, readAtMs: Number.MAX_SAFE_INTEGER + 1 }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        ...page,
        data: [{ ...report, readAtMs: 100, lastReadAtMs: null }],
      }));
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await expect(client.researchRepository.brokerReports.history()).resolves.toEqual(page);
    for (let index = 0; index < 3; index += 1) {
      const error = await client.researchRepository.brokerReports.history()
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(LocalApiError);
      expect(error).toMatchObject({ code: "response_contract_invalid" });
      expect(String(error)).not.toContain("must-not-cross-local-api");
    }
  });

  it("uses history, recent, refresh, paging, search, download, and read routes", async () => {
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/recent")) {
        return jsonResponse({
          data: [{ ...report, readAtMs: 100, lastReadAtMs: 200 }],
          nextCursor: "recent-next",
          source: "localHistory",
        });
      }
      if (path.endsWith("/refresh")) {
        return jsonResponse({ acquired: 2, nextCursor: "cloud-next", source: "cloud" });
      }
      if (path.endsWith("/download")) {
        return jsonResponse({ ...report, downloadState: "current" });
      }
      if (path.endsWith("/read")) {
        return jsonResponse({ ...report, readAtMs: 100, lastReadAtMs: 100 });
      }
      return jsonResponse({ ...page, nextCursor: null });
    });
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await client.researchRepository.brokerReports.history("before/1", 25);
    await expect(client.researchRepository.brokerReports.recent("recent/1", 10))
      .resolves.toEqual({
        data: [{ ...report, readAtMs: 100, lastReadAtMs: 200 }],
        nextCursor: "recent-next",
        source: "localHistory",
      });
    await expect(client.researchRepository.brokerReports.refresh("refresh-1")).resolves.toEqual({
      acquired: 2,
      nextCursor: "cloud-next",
      source: "cloud",
    });
    await client.researchRepository.brokerReports.loadMore("before/2", "more-1");
    await client.researchRepository.brokerReports.search("半导体 & AI", "before/3", 25);
    await client.researchRepository.brokerReports.download(ID, "download-1");
    await client.researchRepository.brokerReports.markRead(ID, "read-1");

    expect(fetch.mock.calls.map(([input, init]) => ({
      path: `${new URL(String(input)).pathname}${new URL(String(input)).search}`,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ?? null,
    }))).toEqual([
      {
        path: "/v1/research-repository/broker-reports/history?before=before%2F1&limit=25",
        method: "GET",
        requestId: null,
        body: null,
      },
      {
        path: "/v1/research-repository/broker-reports/recent?before=recent%2F1&limit=10",
        method: "GET",
        requestId: null,
        body: null,
      },
      {
        path: "/v1/research-repository/broker-reports/refresh",
        method: "POST",
        requestId: "refresh-1",
        body: null,
      },
      {
        path: "/v1/research-repository/broker-reports/load-more",
        method: "POST",
        requestId: "more-1",
        body: JSON.stringify({ before: "before/2" }),
      },
      {
        path: "/v1/research-repository/broker-reports/search?q=%E5%8D%8A%E5%AF%BC%E4%BD%93+%26+AI&before=before%2F3&limit=25",
        method: "GET",
        requestId: null,
        body: null,
      },
      {
        path: `/v1/research-repository/broker-reports/${ID}/download`,
        method: "POST",
        requestId: "download-1",
        body: null,
      },
      {
        path: `/v1/research-repository/broker-reports/${ID}/read`,
        method: "POST",
        requestId: "read-1",
        body: null,
      },
    ]);
  });

  it("builds a PDF.js source with Local API auth only", () => {
    const client = createLocalApiClient(bootstrap, {
      fetch: vi.fn(),
      origin: "http://127.0.0.1:1420",
    });

    expect(client.researchRepository.brokerReports.contentSource(ID, "broker-report-open-1"))
      .toEqual({
        id: `/v1/research-repository/broker-reports/${ID}/content#broker-report-open-1`,
        url: `http://127.0.0.1:43123/v1/research-repository/broker-reports/${ID}/content`,
        httpHeaders: {
          Authorization: "Bearer private-capability-token",
          "X-Catalyst-Request-Id": "broker-report-open-1",
        },
      });
  });

  it("fetches bounded authenticated stdio PDF ranges", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const fetch = vi.fn<FetchLike>(async () => pdfRangeResponse(bytes, 0, 20));
    const client = createLocalApiClient(
      {
        apiVersion: "v1",
        address: "stdio.invalid:0",
        serviceInstanceId: "service-stdio",
        transport: "stdio",
      },
      { fetch, origin: "http://tauri.localhost" },
    );

    const source = client.researchRepository.brokerReports.contentSource(
      ID,
      "broker-report-open-2",
    );
    if (!source.loadRange) throw new Error("expected stdio range loader");
    await expect(source.loadRange(0, 4, new AbortController().signal)).resolves.toEqual({
      begin: 0,
      data: bytes,
      total: 20,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(source.id).toBe(
      `/v1/research-repository/broker-reports/${ID}/content#broker-report-open-2`,
    );
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("x-catalyst-request-id"))
      .toBe("broker-report-open-2");
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("range")).toBe("bytes=0-3");
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["status", () => pdfRangeResponse(new Uint8Array(4), 0, 20, { status: 200 })],
    ["content-range", () => pdfRangeResponse(new Uint8Array(4), 1, 20)],
    ["content-length", () => pdfRangeResponse(new Uint8Array(4), 0, 20, {
      headers: { "content-length": "3" },
    })],
    ["content-type", () => pdfRangeResponse(new Uint8Array(4), 0, 20, {
      headers: { "content-type": "application/octet-stream" },
    })],
    ["body length", () => pdfRangeResponse(new Uint8Array(3), 0, 20, {
      headers: { "content-length": "4", "content-range": "bytes 0-3/20" },
    })],
  ])("rejects an invalid stdio PDF %s without hanging", async (_field, response) => {
    const client = createLocalApiClient(
      {
        apiVersion: "v1",
        address: "stdio.invalid:0",
        serviceInstanceId: "service-stdio",
        transport: "stdio",
      },
      { fetch: vi.fn(async () => response()), origin: "http://tauri.localhost" },
    );
    const source = client.researchRepository.brokerReports.contentSource(ID, "open-invalid");
    if (!source.loadRange) throw new Error("expected stdio range loader");

    await expect(source.loadRange(0, 4, new AbortController().signal)).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });

  it("rejects oversized stdio PDF range requests before dispatch", async () => {
    const fetch = vi.fn<FetchLike>();
    const client = createLocalApiClient(
      {
        apiVersion: "v1",
        address: "stdio.invalid:0",
        serviceInstanceId: "service-stdio",
        transport: "stdio",
      },
      { fetch, origin: "http://tauri.localhost" },
    );
    const source = client.researchRepository.brokerReports.contentSource(ID, "open-oversized");
    if (!source.loadRange) throw new Error("expected stdio range loader");

    await expect(source.loadRange(0, 1_048_577, new AbortController().signal)).rejects
      .toMatchObject({ code: "response_contract_invalid" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts an in-flight stdio PDF range without recording a failure", async () => {
    const onFailure = vi.fn();
    const fetch = vi.fn<FetchLike>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const client = createLocalApiClient(
      {
        apiVersion: "v1",
        address: "stdio.invalid:0",
        serviceInstanceId: "service-stdio",
        transport: "stdio",
      },
      { fetch, origin: "http://tauri.localhost", onFailure },
    );
    const source = client.researchRepository.brokerReports.contentSource(ID, "open-abort");
    if (!source.loadRange) throw new Error("expected stdio range loader");
    const abort = new AbortController();
    const pending = source.loadRange(0, 1_048_576, abort.signal);

    abort.abort(new DOMException("cancelled", "AbortError"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("bounds search by Unicode characters instead of UTF-16 code units", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({
      data: [],
      nextCursor: null,
      source: "cloud",
    }));
    const client = createLocalApiClient(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    });

    await expect(client.researchRepository.brokerReports.search("研".repeat(200)))
      .resolves.toMatchObject({ data: [] });
    await expect(client.researchRepository.brokerReports.search("😀".repeat(200)))
      .resolves.toMatchObject({ data: [] });
    expect(() => client.researchRepository.brokerReports.search("研".repeat(201)))
      .toThrow(LocalApiError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

function pdfRangeResponse(
  body: Uint8Array,
  begin: number,
  total: number,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const end = begin + body.byteLength - 1;
  return new Response(body.slice().buffer as ArrayBuffer, {
    status: init.status ?? 206,
    headers: {
      "content-length": String(body.byteLength),
      "content-range": `bytes ${begin}-${end}/${total}`,
      "content-type": "application/pdf",
      ...init.headers,
    },
  });
}
