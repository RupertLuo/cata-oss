// Boundary: strict PPT Pro Renderer contract tests.

import { describe, expect, it } from "vitest";

import {
  decodePptProCapability,
  decodePptProConversationStart,
  decodePptProFile,
  decodePptProTemplate,
  encodePptProConversationStartRequest,
  type PptProStartRequest,
} from "./contracts";

describe("PPT Pro contracts", () => {
  it("uses only Local Backend-owned opaque file resources in PPT business contracts", () => {
    expect(decodePptProFile({
      id: `file-${"a".repeat(64)}`,
      name: "brief.pdf",
      sha256: "b".repeat(64),
      sizeBytes: 42,
    })).toEqual({
      id: `file-${"a".repeat(64)}`,
      name: "brief.pdf",
      sha256: "b".repeat(64),
      sizeBytes: 42,
    });
    expect(() => decodePptProFile({
      id: `file-${"a".repeat(64)}`,
      name: "brief.pdf",
      sha256: "b".repeat(64),
      sizeBytes: 42,
      path: "/tmp/brief.pdf",
    })).toThrow();
  });

  it("decodes metadata and accepts the bounded legacy preview compatibility shape", () => {
    expect(decodePptProTemplate({
      id: "builtin-white-light-v1",
      kind: "builtin",
      displayName: "机构灰白",
      sourceSha256: "a".repeat(64),
      sizeBytes: 1024,
      createdAt: null,
      status: "ready",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: "2026-08-11T00:00:00Z",
    })).toEqual({
      id: "builtin-white-light-v1",
      kind: "builtin",
      displayName: "机构灰白",
      sourceSha256: "a".repeat(64),
      sizeBytes: 1024,
      status: "ready",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: "2026-08-11T00:00:00Z",
    });
    expect(decodePptProTemplate({
      id: "template-legacy-preview",
      kind: "personal",
      displayName: "旧版模板",
      sourceSha256: "c".repeat(64),
      sizeBytes: 20,
      previewBase64: "PHN2Zz48L3N2Zz4=",
      previewMediaType: "image/svg+xml",
      createdAt: null,
      status: "ready",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: null,
    })).toMatchObject({ id: "template-legacy-preview", status: "ready" });
    expect(() => decodePptProTemplate({
      id: "template-inline-preview",
      kind: "personal",
      displayName: "内联预览",
      sourceSha256: "c".repeat(64),
      sizeBytes: 20,
      previewBase64: "forbidden",
      previewMediaType: "image/svg+xml",
      createdAt: null,
      status: "ready",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: null,
    })).toThrow();
    expect(() => decodePptProTemplate({
      id: "template-1",
      kind: "personal",
      displayName: "我的模板",
      sourceSha256: "b".repeat(64),
      sizeBytes: 20,
      createdAt: "2026-07-27T10:00:00Z",
      status: "parsed",
      compilerVersion: "1",
      availableRoles: ["cover", "body"],
      compiledAt: null,
    })).toThrow();
  });

  it("strictly decodes the authoritative Thread and Turn identities", () => {
    expect(decodePptProConversationStart({ threadId: "thread-ppt", turnId: "turn-ppt" }))
      .toEqual({ threadId: "thread-ppt", turnId: "turn-ppt" });
    expect(() => decodePptProConversationStart({
      threadId: "thread-ppt",
      turnId: "turn-ppt",
      prompt: "forged prompt",
    })).toThrow();
  });

  it("strictly decodes Local Backend-owned capability availability", () => {
    expect(decodePptProCapability({ available: true, reason: null }))
      .toEqual({ available: true });
    expect(decodePptProCapability({ available: false, reason: "skillUnavailable" }))
      .toEqual({ available: false, reason: "skillUnavailable" });
    expect(() => decodePptProCapability({ available: true, reason: "skillUnavailable" }))
      .toThrow();
  });

  it("encodes only business intake and drops every runtime policy override", () => {
    const request: PptProStartRequest = {
      mode: "create",
      scenario: "investmentCommittee",
      focuses: ["competitiveLandscape"],
      pages: { type: "adaptive" },
      template: { type: "template", templateId: "personal-1" },
      referenceFileIds: [`file-${"a".repeat(64)}`],
      otherRequirements: "突出结论",
    };
    const encoded = encodePptProConversationStartRequest({
      intake: {
        ...request,
        model: "attacker-model",
        skills: [{ id: "other", version: "1" }],
        threadSource: "attacker",
        prompt: "attacker prompt",
      } as PptProStartRequest,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "dangerFullAccess",
    } as never);

    expect(encoded).toEqual({
      intake: request,
    });
    expect(JSON.stringify(encoded)).not.toMatch(
      /model|skills|threadSource|prompt|approvalPolicy|approvalsReviewer|sandbox/u,
    );
  });

  it("forwards the selected model and reasoning beside the intake", () => {
    const request = {
      intake: { mode: "reviseExisting" as const, sourcePptxFileId: `file-${"a".repeat(64)}`, referenceFileIds: [], otherRequirements: "修改结论" },
      model: "openai/gpt-5.6-sol", reasoningEffort: "max" as const,
    };
    expect(encodePptProConversationStartRequest(request)).toEqual(request);
  });

  it("encodes reviseExisting without create-only controls", () => {
    expect(encodePptProConversationStartRequest({
      intake: {
        mode: "reviseExisting",
        sourcePptxFileId: `file-${"a".repeat(64)}`,
        referenceFileIds: [`file-${"b".repeat(64)}`],
        otherRequirements: "修改第 5 页",
      },
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "dangerFullAccess",
    } as never)).toEqual({
      intake: {
        mode: "reviseExisting",
        sourcePptxFileId: `file-${"a".repeat(64)}`,
        referenceFileIds: [`file-${"b".repeat(64)}`],
        otherRequirements: "修改第 5 页",
      },
    });
  });
});
