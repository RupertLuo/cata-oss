import {
  decodeCompanyDetailResource,
  decodeCompanyEventPageResource,
  decodeCompanyPageResource,
  decodeCompanyResource,
  decodeCompanySearchResource,
  decodeCompanyUpdateStatusResource,
  decodeFollowedCompaniesOverviewResource,
  decodeModuleRowPageResource,
  decodeQccLoginStatusResource,
  type CompanyDetailResource,
  type CompanyEventPageResource,
  type CompanyEventQuery,
  type CompanyListQuery,
  type CompanyModule,
  type CompanyPageResource,
  type CompanyResource,
  type CompanySearchResource,
  type CompanyUpdateStatusResource,
  type FollowCompaniesRequest,
  type FollowedCompaniesOverviewResource,
  type ModuleRowPageResource,
  type QccLoginStatusResource,
} from "./contracts";

export type {
  CompanyDetailResource,
  CompanyEventPageResource,
  CompanyEventQuery,
  CompanyListQuery,
  CompanyModule,
  CompanyPageResource,
  CompanyResource,
  CompanySearchResource,
  CompanyUpdateStatusResource,
  FollowCompaniesRequest,
  FollowedCompaniesOverviewResource,
  ModuleRowPageResource,
  QccLoginStatusResource,
} from "./contracts";

export interface FollowedCompaniesClient {
  readFollowedCompaniesOverview(signal?: AbortSignal): Promise<FollowedCompaniesOverviewResource>;
  listFollowedCompanies(
    query?: CompanyListQuery,
    signal?: AbortSignal,
  ): Promise<CompanyPageResource>;
  readFollowedCompany(
    creditCode: string,
    signal?: AbortSignal,
  ): Promise<CompanyDetailResource>;
  listFollowedCompanyModuleRows(
    creditCode: string,
    module: CompanyModule,
    offset?: number,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<ModuleRowPageResource>;
  listFollowedCompanyEvents(
    query?: CompanyEventQuery,
    signal?: AbortSignal,
  ): Promise<CompanyEventPageResource>;
  readQccLoginStatus(signal?: AbortSignal): Promise<QccLoginStatusResource>;
  prepareQccLogin(requestId: string): Promise<QccLoginStatusResource>;
  finishQccLogin(requestId: string): Promise<QccLoginStatusResource>;
  searchFollowedCompanies(lines: string[], requestId: string): Promise<CompanySearchResource>;
  followCompanies(
    request: FollowCompaniesRequest,
    requestId: string,
  ): Promise<CompanyPageResource>;
  unfollowCompany(creditCode: string, requestId: string): Promise<CompanyResource>;
  readFollowedCompaniesUpdateStatus(signal?: AbortSignal): Promise<CompanyUpdateStatusResource>;
  startFollowedCompaniesUpdate(requestId: string): Promise<CompanyUpdateStatusResource>;
  stopFollowedCompaniesUpdate(requestId: string): Promise<CompanyUpdateStatusResource>;
  resumeFollowedCompaniesUpdate(
    runId: string,
    requestId: string,
  ): Promise<CompanyUpdateStatusResource>;
}

interface FollowedCompaniesTransport {
  request<T>(path: string, decode: (value: unknown) => T, signal?: AbortSignal): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "DELETE",
    requestId: string,
    body: unknown | undefined,
    decode: (value: unknown) => T,
  ): Promise<T>;
  segment(value: string): string;
  contractError(): Error;
}

const BASE = "/v1/selected-channel/followed-companies";

export function createFollowedCompaniesClient(
  transport: FollowedCompaniesTransport,
): FollowedCompaniesClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch {
      throw transport.contractError();
    }
  };
  return {
    readFollowedCompaniesOverview: (signal) => transport.request(
      `${BASE}/overview`, decode(decodeFollowedCompaniesOverviewResource), signal,
    ),
    listFollowedCompanies: (query = {}, signal) => transport.request(
      `${BASE}/companies${queryString(query)}`,
      decode(decodeCompanyPageResource),
      signal,
    ),
    readFollowedCompany: (creditCode, signal) => transport.request(
      `${BASE}/companies/${transport.segment(creditCode)}`,
      decode(decodeCompanyDetailResource),
      signal,
    ),
    listFollowedCompanyModuleRows: (
      creditCode,
      module,
      offset = 0,
      limit = 50,
      signal,
    ) => transport.request(
      `${BASE}/companies/${transport.segment(creditCode)}/module-rows${queryString({
        module, offset, limit,
      })}`,
      decode(decodeModuleRowPageResource),
      signal,
    ),
    listFollowedCompanyEvents: (query = {}, signal) => transport.request(
      `${BASE}/events${queryString(query)}`,
      decode(decodeCompanyEventPageResource),
      signal,
    ),
    readQccLoginStatus: (signal) => transport.request(
      `${BASE}/qcc/login-status`, decode(decodeQccLoginStatusResource), signal,
    ),
    prepareQccLogin: (requestId) => transport.mutation(
      `${BASE}/qcc/prepare-login`, "POST", requestId, undefined,
      decode(decodeQccLoginStatusResource),
    ),
    finishQccLogin: (requestId) => transport.mutation(
      `${BASE}/qcc/finish-login`, "POST", requestId, undefined,
      decode(decodeQccLoginStatusResource),
    ),
    searchFollowedCompanies: (lines, requestId) => transport.mutation(
      `${BASE}/search`, "POST", requestId, { lines }, decode(decodeCompanySearchResource),
    ),
    followCompanies: (request, requestId) => transport.mutation(
      `${BASE}/follow`, "POST", requestId, request, decode(decodeCompanyPageResource),
    ),
    unfollowCompany: (creditCode, requestId) => transport.mutation(
      `${BASE}/companies/${transport.segment(creditCode)}/follow`,
      "DELETE",
      requestId,
      undefined,
      decode(decodeCompanyResource),
    ),
    readFollowedCompaniesUpdateStatus: (signal) => transport.request(
      `${BASE}/updates/current`, decode(decodeCompanyUpdateStatusResource), signal,
    ),
    startFollowedCompaniesUpdate: (requestId) => transport.mutation(
      `${BASE}/updates`, "POST", requestId, undefined, decode(decodeCompanyUpdateStatusResource),
    ),
    stopFollowedCompaniesUpdate: (requestId) => transport.mutation(
      `${BASE}/updates/current/stop`, "POST", requestId, undefined,
      decode(decodeCompanyUpdateStatusResource),
    ),
    resumeFollowedCompaniesUpdate: (runId, requestId) => transport.mutation(
      `${BASE}/updates/current/resume`, "POST", requestId, { runId },
      decode(decodeCompanyUpdateStatusResource),
    ),
  };
}

function queryString(query: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}
