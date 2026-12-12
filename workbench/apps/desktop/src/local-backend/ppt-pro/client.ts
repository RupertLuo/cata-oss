// Boundary: Renderer-side typed client for the PPT Pro Local API; it performs no workflow
// orchestration, direct Agent Runtime calls, model selection, or filesystem access.

import {
  decodePptProCapability,
  decodePptProConversationStart,
  decodePptProTemplate,
  decodePptProTemplates,
  encodePptProConversationStartRequest,
  encodePptProTemplateImportRequest,
  encodePptProTemplateRenameRequest,
  type PptProCapability,
  type PptProConversationStart,
  type PptProConversationStartRequest,
  type PptProTemplate,
  type PptProTemplateImportRequest,
  type PptProTemplateRenameRequest,
} from "./contracts";

interface PptProTransport {
  request<T>(path: string, decode: (value: unknown) => T): Promise<T>;
  mutation<T>(
    path: string,
    method: "POST" | "DELETE",
    requestId: string,
    body?: unknown,
    decode?: (value: unknown) => T,
  ): Promise<T>;
  requestBlob?(
    path: string,
    maximumBytes?: number,
    acceptedContentTypes?: readonly string[],
  ): Promise<Blob>;
  segment(value: string): string;
  contractError(): Error;
}

export interface PptProClient {
  readPptProCapability(): Promise<PptProCapability>;
  listPptProTemplates(): Promise<PptProTemplate[]>;
  readPptProTemplatePreview(templateId: string): Promise<Blob>;
  importPptProTemplate(
    request: PptProTemplateImportRequest,
    requestId: string,
  ): Promise<PptProTemplate>;
  removePptProTemplate(templateId: string, requestId: string): Promise<void>;
  renamePptProTemplate(
    templateId: string,
    request: PptProTemplateRenameRequest,
    requestId: string,
  ): Promise<PptProTemplate>;
  recompilePptProTemplate(templateId: string, requestId: string): Promise<PptProTemplate>;
  startPptProConversation(
    request: PptProConversationStartRequest,
    requestId: string,
  ): Promise<PptProConversationStart>;
}

export function createPptProClient(transport: PptProTransport): PptProClient {
  const decode = <T>(decoder: (value: unknown) => T) => (value: unknown): T => {
    try {
      return decoder(value);
    } catch {
      throw transport.contractError();
    }
  };
  return {
    readPptProCapability: () =>
      transport.request("/v1/ppt-pro/capability", decode(decodePptProCapability)),
    listPptProTemplates: () =>
      transport.request("/v1/ppt-pro/templates?view=metadata", decode(decodePptProTemplates)),
    readPptProTemplatePreview: (templateId) => {
      if (!transport.requestBlob) return Promise.reject(transport.contractError());
      return transport.requestBlob(
        `/v1/ppt-pro/templates/${transport.segment(templateId)}/preview`,
        2 * 1024 * 1024,
        ["image/svg+xml"],
      );
    },
    importPptProTemplate: (request, requestId) =>
      transport.mutation(
        "/v1/ppt-pro/templates?view=metadata",
        "POST",
        requestId,
        encodePptProTemplateImportRequest(request),
        decode(decodePptProTemplate),
      ),
    removePptProTemplate: async (templateId, requestId) => {
      await transport.mutation(
        `/v1/ppt-pro/templates/${transport.segment(templateId)}`,
        "DELETE",
        requestId,
      );
    },
    renamePptProTemplate: (templateId, request, requestId) =>
      transport.mutation(
        `/v1/ppt-pro/templates/${transport.segment(templateId)}/rename?view=metadata`,
        "POST",
        requestId,
        encodePptProTemplateRenameRequest(request),
        decode(decodePptProTemplate),
      ),
    recompilePptProTemplate: (templateId, requestId) =>
      transport.mutation(
        `/v1/ppt-pro/templates/${transport.segment(templateId)}/recompile?view=metadata`,
        "POST",
        requestId,
        undefined,
        decode(decodePptProTemplate),
      ),
    startPptProConversation: (request, requestId) =>
      transport.mutation(
        "/v1/ppt-pro/conversations",
        "POST",
        requestId,
        encodePptProConversationStartRequest(request),
        decode(decodePptProConversationStart),
      ),
  };
}
