// Boundary: Workbench Renderer authenticated Local API client; validates bounded Local Backend responses and never calls Agent Runtime directly.
import type {
  CapabilityPrewarmResource,
} from "./contracts";
import {
  localApiCapabilityToken,
  type LocalApiBootstrap,
} from "./client/bootstrap";
import { decodeStableError, toAppFailure } from "./app-failure";
import {
  createFollowedCompaniesClient,
} from "./selected-channel/followed-companies/client";
import { createHomeClient } from "./selected-channel/home/client";
import {
  createBrokerReportsClient,
} from "./research-repository/broker-reports/client";
import {
  createRssClient,
} from "./selected-channel/rss/client";
import { createWechatClient } from "./selected-channel/wechat/client";
import type { SelectedChannelClients } from "./selected-channel";
import type { ResearchRepositoryClients } from "./research-repository";
import type { BrokerReportPdfRange } from "./research-repository/broker-reports/contracts";
import { createPptProClient, type PptProClient } from "./ppt-pro/client";
import { createMeetingClient, type MeetingClient } from "./meeting";
import { LocalApiError } from "./local-api-error";
import {
  createLocalApiTransport,
  type FetchLike,
  type LocalApiClientOptions,
} from "./client/local-api-transport";
import {
  createAutomationClient,
  type AutomationClient,
} from "./client/automation-client";
import {
  createAccountClient,
  type AccountClient,
} from "./client/account-client";
import {
  createSettingsClient,
  type SettingsClient,
} from "./client/settings-client";
import {
  createIntegrationClient,
  type IntegrationClient,
} from "./client/integration-client";
import {
  createWorkspaceClient,
  type WorkspaceClient,
} from "./client/workspace-client";
import {
  createConversationClient,
  type ConversationClient,
} from "./client/conversation-client";
import {
  createArtifactClient,
  type ArtifactClient,
} from "./client/artifact-client";
import {
  createRuntimeClient,
  type RuntimeClient,
} from "./client/runtime-client";
import {
  createTransferStationClient,
  type TransferStationClient,
} from "./transfer-station";
import {
  createDataHealthClient,
  type DataHealthClient,
} from "./client/data-health-client";
import {
  createLocalProfilesClient,
  type LocalProfilesClient,
} from "./client/local-profiles-client";
import { createTodoClient, type TodoClient } from "./client/todo-client";

export { LocalApiError } from "./local-api-error";
export {
  decodeSettingsResource,
  encodeSettingsUpdateRequest,
} from "./client/settings-client";
export {
  decodeMeetingTranscriptionResource,
} from "./client/runtime-client";
export type {
  FetchLike,
  LocalApiClientOptions,
} from "./client/local-api-transport";

export interface LocalApiClient
  extends PptProClient,
    AutomationClient,
    AccountClient,
    SettingsClient,
    IntegrationClient,
    WorkspaceClient,
    ConversationClient,
    ArtifactClient,
    RuntimeClient,
    DataHealthClient,
    LocalProfilesClient,
    TodoClient {
  selectedChannel: SelectedChannelClients;
  researchRepository: ResearchRepositoryClients;
  transferStation: TransferStationClient;
  meeting: MeetingClient;
  prewarmCapabilities(
    releases: CapabilityPrewarmResource["ready"],
    requestId: string,
  ): Promise<CapabilityPrewarmResource>;
}

export function createLocalApiClient(
  bootstrap: LocalApiBootstrap,
  options: LocalApiClientOptions,
): LocalApiClient {
  const httpBase = `http://${bootstrap.address}`;
  const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const transport = createLocalApiTransport(bootstrap, options);
  const { mutation, request, requestBlob } = transport;
  const capabilityToken = localApiCapabilityToken(bootstrap);
  const account = createAccountClient(transport);
  const automation = createAutomationClient(transport);
  const dataHealth = createDataHealthClient(transport);
  const localProfiles = createLocalProfilesClient(transport);
  const integrations = createIntegrationClient(transport);
  const settings = createSettingsClient(transport);
  const workspace = createWorkspaceClient(transport);
  const conversation = createConversationClient(transport);
  const artifacts = createArtifactClient(transport);
  const runtime = createRuntimeClient(transport, bootstrap.serviceInstanceId);
  const todos = createTodoClient(transport);

  const wechat = createWechatClient({
    request: (path, decode, signal) => request(path, { signal }, decode),
    mutation,
    requestBlob,
    segment,
    contractError: LocalApiError.contract,
  });
  const followedCompanies = createFollowedCompaniesClient({
    request: (path, decode, signal) => request(path, { signal }, decode),
    mutation,
    segment,
    contractError: LocalApiError.contract,
  });
  const home = createHomeClient({
    request: (path, decode, signal) => request(path, { signal }, decode),
    mutation,
    segment,
    contractError: LocalApiError.contract,
  });
  async function requestPdfRange(
    path: string,
    loadId: string,
    begin: number,
    end: number,
    signal: AbortSignal,
  ): Promise<BrokerReportPdfRange> {
    signal.throwIfAborted();
    if (
      !Number.isSafeInteger(begin)
      || !Number.isSafeInteger(end)
      || begin < 0
      || end <= begin
      || end - begin > PDF_RANGE_BYTES
    ) {
      throwPdfFailure(path, LocalApiError.contract());
    }
    const headers = new Headers();
    headers.set("accept", "application/pdf");
    headers.set("authorization", `Bearer ${capabilityToken}`);
    headers.set("origin", options.origin);
    headers.set("range", `bytes=${begin}-${end - 1}`);
    headers.set("x-catalyst-request-id", loadId);
    let response: Response;
    try {
      response = await fetch(`${httpBase}${path}`, { headers, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throwPdfFailure(path, LocalApiError.network());
    }
    if (!response.ok) {
      let body: unknown;
      try {
        body = await parseJson(response);
      } catch (error) {
        if (signal.aborted) throw error;
        return throwPdfFailure(path, error);
      }
      signal.throwIfAborted();
      throwPdfFailure(path, new LocalApiError(response.status, decodeStableError(body)));
    }
    signal.throwIfAborted();
    const contentRange = parsePdfContentRange(response.headers.get("content-range"));
    const contentLength = parsePositiveSafeInteger(response.headers.get("content-length"));
    const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    const expectedEnd = contentRange
      ? Math.min(end, contentRange.total) - 1
      : -1;
    if (
      response.status !== 206
      || contentType !== "application/pdf"
      || !contentRange
      || contentRange.begin !== begin
      || contentRange.end !== expectedEnd
      || contentRange.end - contentRange.begin + 1 !== contentLength
      || contentLength > PDF_RANGE_BYTES
    ) {
      throwPdfFailure(path, LocalApiError.contract());
    }
    let data: Uint8Array;
    try {
      data = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (signal.aborted) throw error;
      return throwPdfFailure(path, error);
    }
    if (signal.aborted) throw signal.reason;
    if (data.byteLength !== contentLength) {
      throwPdfFailure(path, LocalApiError.contract());
    }
    return { begin, data, total: contentRange.total };
  }

  function throwPdfFailure(path: string, error: unknown): never {
    const fallback = LocalApiError.contract();
    const failure = toAppFailure(error, fallback);
    const rejection = error instanceof LocalApiError
      ? error
      : new LocalApiError(failure.status ?? fallback.status, failure);
    try {
      options.onFailure?.(`GET ${path}`, failure);
    } catch {
      console.error("[catalyst-diagnostics] local-api.pdf.on-failure:diagnostic_sink_failed");
    }
    throw rejection;
  }
  const brokerReports = createBrokerReportsClient({
    request: (path, decode, signal) => request(path, { signal }, decode),
    mutation,
    // Under stdio there is no loopback URL for pdfjs, so bridge its range
    // transport to bounded requests routed through the authenticated IPC fetch.
    contentSource: (path, loadId) => {
      if (bootstrap.transport === "stdio") {
        return {
          url: "",
          httpHeaders: {
            Authorization: "",
            "X-Catalyst-Request-Id": loadId,
          },
          id: `${path}#${loadId}`,
          loadRange: (begin, end, signal) =>
            requestPdfRange(path, loadId, begin, end, signal),
        };
      }
      return {
        url: `${httpBase}${path}`,
        httpHeaders: {
          Authorization: `Bearer ${capabilityToken}`,
          "X-Catalyst-Request-Id": loadId,
        },
        id: `${path}#${loadId}`,
      };
    },
    segment,
    contractError: LocalApiError.contract,
  });
  const rss = createRssClient({
    request: (path, decode, signal) => request(path, { signal }, decode),
    contractError: LocalApiError.contract,
  });
  const pptPro = createPptProClient({
    request: (path, decode) => request(path, {}, decode),
    mutation,
    requestBlob,
    segment,
    contractError: LocalApiError.contract,
  });
  const meeting = createMeetingClient({
    request: (path, decode, signal) => request(path, { signal }, decode),
    mutation,
    segment,
    contractError: LocalApiError.contract,
  });
  const transferStation = createTransferStationClient({
    request: (path, decode) => request(path, {}, decode),
    mutation,
    segment,
    contractError: LocalApiError.contract,
  });

  const client = {
    ...account,
    ...artifacts,
    ...automation,
    ...conversation,
    ...dataHealth,
    ...localProfiles,
    ...integrations,
    ...runtime,
    ...settings,
    ...todos,
    ...workspace,
    ...pptPro,
    selectedChannel: { followedCompanies, home, rss, wechat },
    researchRepository: { brokerReports },
    transferStation,
    meeting,
    prewarmCapabilities: (releases, requestId) =>
      mutation("/v1/capabilities/prewarm", "POST", requestId, { releases }),
  } satisfies LocalApiClient;
  return client;
}

const PDF_RANGE_BYTES = 1_048_576;

function parsePdfContentRange(value: string | null): {
  begin: number;
  end: number;
  total: number;
} | null {
  const match = /^bytes (0|[1-9]\d*)-(0|[1-9]\d*)\/([1-9]\d*)$/u.exec(value ?? "");
  if (!match) return null;
  const begin = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(begin)
    || !Number.isSafeInteger(end)
    || !Number.isSafeInteger(total)
    || begin > end
    || end >= total
  ) return null;
  return { begin, end, total };
}

function parsePositiveSafeInteger(value: string | null): number {
  if (!/^[1-9]\d*$/u.test(value ?? "")) return -1;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : -1;
}

async function parseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    if (!response.ok) {
      return {};
    }
    throw new LocalApiError(response.status, {
      ...decodeStableError({
        code: "invalid_response",
        message: "Cata Local Backend returned an invalid response.",
        action: "Reconnect the desktop service.",
      }),
    });
  }
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
