import {
  BrokerReportContractError,
  decodeBrokerReportPageResource,
  decodeBrokerReportRefreshResource,
  decodeBrokerReportResource,
  type BrokerReportPageResource,
  type BrokerReportPdfSource,
  type BrokerReportRefreshResource,
  type BrokerReportResource,
} from "./contracts";

export interface BrokerReportsClient {
  history(
    before?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<BrokerReportPageResource>;
  recent(
    before?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<BrokerReportPageResource>;
  refresh(requestId: string): Promise<BrokerReportRefreshResource>;
  loadMore(before: string, requestId: string): Promise<BrokerReportPageResource>;
  search(
    query: string,
    before?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<BrokerReportPageResource>;
  download(reportId: string, requestId: string): Promise<BrokerReportResource>;
  markRead(
    reportId: string,
    requestId: string,
  ): Promise<BrokerReportResource>;
  contentSource(reportId: string, loadId: string): BrokerReportPdfSource;
}

interface BrokerReportsTransport {
  request<T>(path: string, decode: (value: unknown) => T, signal?: AbortSignal): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST",
    requestId: string,
    body: unknown | undefined,
    decode: (value: unknown) => T,
  ): Promise<T>;
  contentSource(path: string, loadId: string): BrokerReportPdfSource;
  segment(value: string): string;
  contractError(): Error;
}

const BASE = "/v1/research-repository/broker-reports";

export function createBrokerReportsClient(
  transport: BrokerReportsTransport,
): BrokerReportsClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch (error) {
      if (error instanceof BrokerReportContractError) throw transport.contractError();
      throw error;
    }
  };
  return {
    history: (before, limit = 50, signal) => transport.request(
      `${BASE}/history${pageQuery(before, limit, transport.contractError)}`,
      decode(decodeBrokerReportPageResource),
      signal,
    ),
    recent: (before, limit = 10, signal) => transport.request(
      `${BASE}/recent${pageQuery(before, limit, transport.contractError)}`,
      decode(decodeBrokerReportPageResource),
      signal,
    ),
    refresh: (requestId) => transport.mutation(
      `${BASE}/refresh`,
      "POST",
      requestId,
      undefined,
      decode(decodeBrokerReportRefreshResource),
    ),
    loadMore: (before, requestId) => transport.mutation(
      `${BASE}/load-more`,
      "POST",
      requestId,
      { before: validCursor(before, transport.contractError) },
      decode(decodeBrokerReportPageResource),
    ),
    search: (query, before, limit = 50, signal) => {
      const trimmed = query.trim();
      if (!trimmed || [...trimmed].length > 200) throw transport.contractError();
      const params = new URLSearchParams({ q: trimmed });
      if (before !== undefined) params.set("before", validCursor(before, transport.contractError));
      params.set("limit", String(validLimit(limit, transport.contractError)));
      return transport.request(
        `${BASE}/search?${params}`,
        decode(decodeBrokerReportPageResource),
        signal,
      );
    },
    download: (reportId, requestId) => transport.mutation(
      `${BASE}/${transport.segment(validIdentity(reportId, "rh_", transport.contractError))}/download`,
      "POST",
      requestId,
      undefined,
      decode(decodeBrokerReportResource),
    ),
    markRead: (reportId, requestId) => transport.mutation(
      `${BASE}/${transport.segment(validIdentity(reportId, "rh_", transport.contractError))}/read`,
      "POST",
      requestId,
      undefined,
      decode(decodeBrokerReportResource),
    ),
    contentSource: (reportId, loadId) => transport.contentSource(
      `${BASE}/${transport.segment(validIdentity(reportId, "rh_", transport.contractError))}/content`,
      loadId,
    ),
  };
}

function validIdentity(
  value: string,
  prefix: "rh_",
  contractError: () => Error,
): string {
  if (!new RegExp(`^${prefix}[0-9a-f]{64}$`, "u").test(value)) throw contractError();
  return value;
}

function pageQuery(
  before: string | undefined,
  limit: number,
  contractError: () => Error,
): string {
  const params = new URLSearchParams();
  if (before !== undefined) params.set("before", validCursor(before, contractError));
  params.set("limit", String(validLimit(limit, contractError)));
  return `?${params}`;
}

function validCursor(value: string, contractError: () => Error): string {
  if (!value || value.length > 4_096) throw contractError();
  return value;
}

function validLimit(value: number, contractError: () => Error): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 50) throw contractError();
  return value;
}
