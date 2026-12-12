import { describe, expect, it } from "vitest";

import {
  createThreadStartRequest,
  encodeThreadSource,
} from "./thread-start";

describe("encodeThreadSource", () => {
  it("encodes standard and launcher origins into bounded Runtime sources", () => {
    expect(encodeThreadSource({ type: "standard" })).toBe("catalyst:standard");
    expect(encodeThreadSource({ type: "quickstart", launcherId: "industry-report" }))
      .toBe("catalyst:quickstart:industry-report");
    expect(encodeThreadSource({ type: "meeting", launcherId: "meeting-minute" }))
      .toBe("catalyst:meeting:meeting-minute");
  });
});

describe("createThreadStartRequest", () => {
  it("passes the selected native-compatible reasoning effort to Cata threads", () => {
    expect(
      createThreadStartRequest(
        [{ id: "market-report", version: "1.0.0" }],
        {
          modelId: "deepseek/deepseek-v4-pro",
          modelProvider: "catalyst",
          displayName: "DeepSeek V4 Pro",
          providerId: "deepseek",
          providerDisplayName: "DeepSeek",
        },
        { type: "temporary" },
        "xhigh",
      ),
    ).toEqual({
      ephemeral: false,
      model: "deepseek/deepseek-v4-pro",
      modelProvider: "catalyst",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "dangerFullAccess",
      reasoningEffort: "xhigh",
      threadSource: "catalyst:standard",
      skills: [{ id: "market-report", version: "1.0.0" }],
      initialPlacement: { type: "temporary" },
    });
  });

  it("uses the saved permission defaults only for newly created threads", () => {
    expect(
      createThreadStartRequest(
        [],
        {
          modelId: "deepseek/deepseek-v4-pro",
          modelProvider: "catalyst",
          displayName: "DeepSeek V4 Pro",
          providerId: "deepseek",
          providerDisplayName: "DeepSeek",
        },
        { type: "temporary" },
        "high",
        {
          approvalPolicy: "never",
          sandbox: "readOnly",
        },
      ),
    ).toMatchObject({
      approvalPolicy: "never",
      sandbox: "readOnly",
      model: "deepseek/deepseek-v4-pro",
      modelProvider: "catalyst",
    });
  });

  it("routes auto approval through the runtime reviewer", () => {
    expect(
      createThreadStartRequest(
        [],
        {
          modelId: "deepseek/deepseek-v4-pro",
          modelProvider: "catalyst",
          displayName: "DeepSeek V4 Pro",
          providerId: "deepseek",
          providerDisplayName: "DeepSeek",
        },
        { type: "temporary" },
        "high",
        {
          approvalPolicy: "onRequest",
          approvalsReviewer: "autoReview",
          sandbox: "workspaceWrite",
        },
      ),
    ).toMatchObject({
      approvalPolicy: "onRequest",
      approvalsReviewer: "autoReview",
      sandbox: "workspaceWrite",
    });
  });

  it("writes an explicit launcher origin into the native thread request", () => {
    expect(
      createThreadStartRequest(
        [],
        {
          modelId: "deepseek/deepseek-v4-pro",
          modelProvider: "catalyst",
          displayName: "DeepSeek V4 Pro",
          providerId: "deepseek",
          providerDisplayName: "DeepSeek",
        },
        { type: "temporary" },
        "high",
        undefined,
        { type: "quickstart", launcherId: "industry-report" },
      ),
    ).toMatchObject({ threadSource: "catalyst:quickstart:industry-report" });
  });
});
