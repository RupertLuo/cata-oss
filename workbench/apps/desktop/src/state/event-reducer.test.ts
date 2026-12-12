// Boundary: Renderer event-projection tests; verifies Local Backend events cannot create invalid UI ownership.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import type { AppFailure } from "../local-backend/app-failure";
import type { EventEnvelope, ThreadResource } from "../local-backend/contracts";
import { decodeEventEnvelope, EVENT_CONTRACT_REGISTRY } from "./event-contract";
import { reduceWorkbenchEvent } from "./event-reducer";
import { initialWorkbenchState } from "./workbench-store";

function testFailure(code: string): AppFailure {
  return {
    status: null,
    code,
    message: `${code} message`,
    action: null,
    retryable: null,
    diagnostic: null,
  };
}

function thread(): ThreadResource {
  return {
    id: "thread-1",
    name: null,
    preview: "hello",
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "D:\\workspace",
    turns: [
      {
        id: "turn-1",
        state: "inProgress",
        items: [
          {
            id: "reasoning-1",
            kind: "reasoning",
            state: "streaming",
            reasoningSummary: ["visible summary"],
            reasoningContent: ["visible detail"],
          },
        ],
      },
    ],
  };
}

function event(sequence: number): EventEnvelope<ThreadResource> {
  return {
    serviceInstanceId: "service-1",
    sequence,
    revision: sequence + 1,
    kind: "thread.updated",
    payload: thread(),
  };
}

describe("reduceWorkbenchEvent", () => {
  it("freezes the event contract registry kinds and consumer locations", () => {
    expect(Object.fromEntries(
      Object.entries(EVENT_CONTRACT_REGISTRY)
        .map(([kind, contract]) => [kind, contract.consumer]),
    )).toEqual({
      "account.updated": "rootProjection",
      "account.usageUpdated": "rootProjection",
      "automation.updated": "automation",
      "automation.run.updated": "automation",
      "catalog.updated": "settings",
      "integrations.updated": "integration",
      "interaction.updated": "rootProjection",
      "legacyHistory.claimed": "recovery",
      "meeting.updated": "meeting",
      "meetingTranscription.updated": "rootProjection",
      "researchRepository.brokerReports.downloadProgress": "researchRepository",
      "researchRepository.brokerReports.openProgress": "researchRepository",
      "runtime.resyncRequired": "rootProjection",
      "runtime.stateChanged": "rootProjection",
      "selectedChannel.followedCompanies.progress": "selectedChannel",
      "selectedChannel.followedCompanies.updated": "selectedChannel",
      "selectedChannel.rss.syncProgress": "selectedChannel",
      "selectedChannel.rss.updated": "selectedChannel",
      "selectedChannel.wechat.refreshProgress": "selectedChannel",
      "selectedChannel.wechat.subscriptionNotificationsUpdated": "selectedChannel",
      "selectedChannel.wechat.subscriptionOperationsUpdated": "selectedChannel",
      "selectedChannel.wechat.updated": "selectedChannel",
      "settings.updated": "settings",
      "thread.archived": "rootProjection",
      "thread.compactionChanged": "rootProjection",
      "thread.contextUsageUpdated": "rootProjection",
      "thread.unarchived": "rootProjection",
      "thread.updated": "rootProjection",
      "transferStation.updated": "transferStation",
      "workspace.updated": "workspace",
    });
  });

  it.each([
    {},
    { schemaVersion: 2, resourceCount: 1 },
    { schemaVersion: 1, resourceCount: 0 },
    { schemaVersion: 1, resourceCount: -1 },
    { schemaVersion: 1, resourceCount: 1.5 },
    { schemaVersion: 1, resourceCount: Number.MAX_SAFE_INTEGER + 1 },
    { schemaVersion: 1, resourceCount: 1, accountId: "forbidden" },
  ])("rejects a malformed legacyHistory.claimed payload", (payload) => {
    expect(() => decodeEventEnvelope({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "legacyHistory.claimed",
      payload,
    })).toThrow("invalid event payload");
  });

  it.each([
    {},
    { accountEpoch: -1, usage: {} },
    { accountEpoch: 1.5, usage: {} },
    { accountEpoch: 1, usage: {} },
  ])("rejects a malformed account.usageUpdated payload", (payload) => {
    expect(() => decodeEventEnvelope({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 1,
      kind: "account.usageUpdated",
      payload,
    })).toThrow("invalid event payload");
  });

  it.each([
    ["account usage", "account.usageUpdated", {}],
    ["interaction", "interaction.updated", {
      data: [{
        id: "interaction-1",
        kind: "commandApproval",
        threadId: "thread-1",
      }],
    }],
    ["runtime lifecycle", "runtime.stateChanged", {}],
    ["thread snapshot", "thread.updated", {}],
    ["thread archive", "thread.archived", {}],
    ["thread compaction", "thread.compactionChanged", { threadId: "thread-1" }],
    ["thread context", "thread.contextUsageUpdated", { threadId: "thread-1" }],
  ])("requires resync for invalid known event payload: %s", (_label, kind, payload) => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind,
      payload,
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
    expect(result.state.lastSequence).toBe(0);
    expect(result.state.revision).toBe(current.revision);
  });

  it("strictly accepts the terminal thread identity shape", () => {
    const decoded = decodeEventEnvelope({
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 7,
      kind: "thread.updated",
      payload: { threadId: "thread-1", turnId: "turn-1" },
    });

    expect(decoded.payload).toEqual({ threadId: "thread-1", turnId: "turn-1" });
    expect(() => decodeEventEnvelope({
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 8,
      kind: "thread.updated",
      payload: { threadId: "thread-1", turnId: "turn-1", revision: 99 },
    })).toThrow("invalid event payload");
  });

  it.each([
    ["read path element is not a string", {
      readPaths: [{}],
    }],
    ["question option description is not a string", {
      questions: [{
        id: "question-1",
        header: "Header",
        question: "Question?",
        isOther: false,
        isSecret: false,
        options: [{ label: "Choice", description: {} }],
      }],
    }],
    ["elicitation options is not an array", {
      elicitationFields: [{
        id: "field-1",
        title: "Field",
        required: false,
        kind: "select",
        options: {},
      }],
    }],
    ["elicitation field kind is unknown", {
      elicitationFields: [{
        id: "field-1",
        title: "Field",
        required: false,
        kind: "futureKind",
      }],
    }],
    ["exec policy pattern contains a non-string", {
      approvalChoices: [{
        id: "acceptWithExecpolicyAmendment",
        label: "Accept",
        persistenceMatch: { type: "execPolicy", pattern: ["git", {}] },
      }],
    }],
    ["elicitation mode is unknown", {
      elicitationMode: "futureMode",
    }],
  ])("requires resync for invalid nested interaction payload: %s", (_label, nested) => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "interaction.updated",
      payload: {
        data: [{
          id: "interaction-1",
          expiresAtMs: 1,
          kind: "mcpElicitation",
          threadId: "thread-1",
          ...nested,
        }],
      },
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
    expect(result.state.lastSequence).toBe(0);
    expect(result.state.revision).toBe(current.revision);
  });

  it("applies a valid nested interaction payload with additive fields", () => {
    const incoming = {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "interaction.updated",
      futureEnvelopeField: "ignored",
      payload: {
        futurePayloadField: "ignored",
        data: [{
          id: "interaction-1",
          expiresAtMs: 1,
          kind: "mcpElicitation",
          threadId: "thread-1",
          elicitationMode: "form",
          readPaths: ["/readable"],
          writePaths: ["/writable"],
          questions: [{
            id: "question-1",
            header: "Header",
            question: "Question?",
            isOther: false,
            isSecret: false,
            futureQuestionField: true,
            options: [{
              label: "Choice",
              description: "Description",
              futureOptionField: true,
            }],
          }],
          elicitationFields: [{
            id: "field-without-options",
            title: "Name",
            required: true,
            kind: "text",
            futureFieldProperty: true,
          }, {
            id: "field-with-options",
            title: "Environment",
            required: false,
            kind: "select",
            defaultValue: "production",
            options: [{
              value: "production",
              label: "Production",
              futureOptionProperty: true,
            }],
          }],
          approvalChoices: [{
            id: "acceptWithExecpolicyAmendment",
            label: "Accept command",
            persistenceScope: "execPolicy",
            persistenceMatch: {
              type: "execPolicy",
              pattern: ["git", "status"],
              futureMatchField: true,
            },
          }, {
            id: "applyNetworkPolicyAmendment",
            label: "Allow host",
            persistenceScope: "networkPolicy",
            persistenceMatch: {
              type: "networkPolicy",
              host: "example.com",
              action: "allow",
              futureMatchField: true,
            },
          }],
          futureInteractionField: true,
        }],
      },
    };
    const result = reduceWorkbenchEvent(initialWorkbenchState(), incoming);

    const interaction = result.state.interactions["interaction-1"];
    expect(result.outcome).toBe("applied");
    expect(result.state.lastSequence).toBe(1);
    expect(result.state.revision).toBe(2);
    expect(interaction?.readPaths).toEqual(["/readable"]);
    expect(interaction?.writePaths).toEqual(["/writable"]);
    expect(interaction?.questions?.[0]?.options?.[0]?.description).toBe("Description");
    expect(interaction?.elicitationFields?.[0]?.options).toEqual([]);
    expect(interaction?.elicitationFields?.[1]).toMatchObject({
      defaultValue: "production",
      options: [{ value: "production", label: "Production" }],
    });
    expect(interaction?.approvalChoices?.[0]?.persistenceMatch).toEqual({
      type: "execPolicy",
      pattern: ["git", "status"],
      futureMatchField: true,
    });
    expect(interaction?.approvalChoices?.[1]?.persistenceMatch).toEqual({
      type: "networkPolicy",
      host: "example.com",
      action: "allow",
      futureMatchField: true,
    });
    expect(interaction).toMatchObject({ futureInteractionField: true });
    expect(interaction?.questions?.[0]).toMatchObject({ futureQuestionField: true });
  });

  it("preserves unknown and additive event compatibility", () => {
    const unknownEnvelope = {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "future.event",
      payload: { future: true },
      futureEnvelopeField: "ignored",
    };
    const unknown = reduceWorkbenchEvent(initialWorkbenchState(), unknownEnvelope);
    const additiveEnvelope = {
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "runtime.stateChanged",
      payload: { state: "ready", futurePayloadField: "ignored" },
      futureEnvelopeField: "ignored",
    };
    const additive = reduceWorkbenchEvent(unknown.state, additiveEnvelope);

    expect(unknown.outcome).toBe("applied");
    expect(unknown.state.lastSequence).toBe(1);
    expect(additive.outcome).toBe("applied");
    expect(additive.state.lastSequence).toBe(2);
    expect(additive.state.rootState).toBe("ready");
  });

  it("applies the shared Rust event fixture through the real event decoder", () => {
    const fixturePath = resolve(
      process.cwd(),
      "../../crates/local-api/tests/fixtures/event-contract.json",
    );
    const fixture = decodeEventEnvelope(JSON.parse(readFileSync(fixturePath, "utf8")));

    const result = reduceWorkbenchEvent(initialWorkbenchState(), fixture);

    expect(result.outcome).toBe("applied");
    expect(result.state.serviceInstanceId).toBe("service-contract-fixture");
    expect(result.state.lastSequence).toBe(1);
    expect(result.state.revision).toBe(17);
    expect(result.state.rootState).toBe("ready");
  });

  it("replaces the Transfer Station from its full snapshot event", () => {
    const current = initialWorkbenchState();
    current.transferStation.items = [{
      id: "old",
      sourceKind: "file",
      title: "old.pdf",
      status: "ready",
      error: null,
      createdAt: 1,
      updatedAt: 1,
    }];
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "transferStation.updated",
      payload: {
        items: [{
          id: "new",
          sourceKind: "brokerReport",
          title: "新研报",
          status: "preparing",
          error: null,
          createdAt: 2,
          updatedAt: 2,
        }],
      },
    });

    expect(result.outcome).toBe("applied");
    expect(result.state.transferStation.items.map((item) => item.id)).toEqual(["new"]);
  });

  it("strictly applies meeting transcription progress", () => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
    };
    const payload = {
      sessionId: "meeting-1",
      source: "onlineLive",
      state: "recording",
      elapsedMs: 3660,
      inputName: null,
      progress: null,
      segments: [{ startMs: 3660, endMs: null, speaker: null, text: "实时内容" }],
      transcriptPath: null,
      recordingPaths: [],
      recordingAvailable: false,
      errorCode: null,
    } as const;
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "meetingTranscription.updated",
      payload,
    });
    expect(result.outcome).toBe("applied");
    expect(result.state.meetingTranscription).toEqual(payload);
  });

  it("treats meeting.updated as invalidation without trusting its payload", () => {
    const meeting = {
      ...initialWorkbenchState().meeting,
      query: "产品",
    };
    const current = {
      ...initialWorkbenchState(),
      meeting,
      serviceInstanceId: "service-1",
    };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "meeting.updated",
      payload: {
        meetingId: "a".repeat(32),
        files: [{ path: "/private/must-not-enter-renderer-state" }],
      },
    });

    expect(result.outcome).toBe("applied");
    expect(result.state.meeting).toBe(meeting);
    expect(result.state.lastSequence).toBe(1);
  });

  it("requires resync for malformed meeting transcription progress", () => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
    };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "meetingTranscription.updated",
      payload: {
        sessionId: "meeting-1",
        source: "onlineLive",
        state: "completed",
        elapsedMs: 1,
        segments: [],
        transcriptPath: null,
        errorCode: null,
      },
    });
    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
  });

  it("strictly applies selected channel refresh progress", () => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
    };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "selectedChannel.wechat.refreshProgress",
      payload: {
        status: "running", phase: "metadata", completed: 2, total: 4,
        summary: null, errorCode: null,
      },
    });
    expect(result.outcome).toBe("applied");
    expect(result.state.selectedChannel.wechat.refreshStatus).toMatchObject({
      status: "running", phase: "metadata", completed: 2, total: 4,
    });
  });

  it("updates only RSS sync status for RSS events", () => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
    };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "selectedChannel.rss.syncProgress",
      payload: {
        status: "running",
        completed: 1,
        total: 2,
        succeeded: 1,
        failed: 0,
        articleDiscovered: 3,
        lastSuccessAtMs: null,
        errorCode: null,
      },
    });
    expect(result.outcome).toBe("applied");
    expect(result.state.selectedChannel.rss.syncStatus).toMatchObject({
      status: "running",
      completed: 1,
      total: 2,
    });
    expect(result.state.selectedChannel.wechat).toBe(current.selectedChannel.wechat);
    expect(result.state.selectedChannel.followedCompanies)
      .toBe(current.selectedChannel.followedCompanies);
  });

  it("requires resync for malformed RSS status", () => {
    const current = { ...initialWorkbenchState(), serviceInstanceId: "service-1" };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "selectedChannel.rss.updated",
      payload: {
        status: "completed",
        completed: 2,
        total: 1,
        succeeded: 1,
        failed: 0,
        articleDiscovered: 0,
        lastSuccessAtMs: null,
        errorCode: null,
      },
    });
    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
  });

  it("updates only followed-company progress and invalidates data on updated", () => {
    const current = { ...initialWorkbenchState(), serviceInstanceId: "service-1" };
    const progress = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "selectedChannel.followedCompanies.progress",
      payload: {
        status: "running", runId: "run-1", totalCompanies: 2, completedCompanies: 1,
        currentCompanyName: "示例企业", currentModule: "registration",
        stopRequested: false, errorCode: null, startedAtMs: 1, finishedAtMs: null,
      },
    });
    expect(progress.outcome).toBe("applied");
    expect(progress.state.selectedChannel.followedCompanies.updateStatus.status).toBe("running");
    expect(progress.state.selectedChannel.wechat).toBe(current.selectedChannel.wechat);

    const updated = reduceWorkbenchEvent(progress.state, {
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "selectedChannel.followedCompanies.updated",
      payload: { ignored: "invalidation-only" },
    });
    expect(updated.state.selectedChannel.followedCompanies.dataVersion).toBe(1);
    expect(updated.state.selectedChannel.followedCompanies.updateStatus)
      .toBe(progress.state.selectedChannel.followedCompanies.updateStatus);
  });

  it("requires resync for malformed followed-company progress", () => {
    const current = { ...initialWorkbenchState(), serviceInstanceId: "service-1" };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "selectedChannel.followedCompanies.progress",
      payload: {
        status: "running", runId: null, totalCompanies: 1, completedCompanies: 2,
        currentCompanyName: null, currentModule: null, stopRequested: false,
        errorCode: null, startedAtMs: null, finishedAtMs: null,
      },
    });
    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
  });
  it.each([
    ["unknown field", {
      revision: 2,
      appearance: { theme: "catalyst-dark", language: "en-US" },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never", sandbox: "readOnly" },
      schemaVersion: 2,
    }],
    ["invalid enum", {
      revision: 2,
      appearance: { theme: "DO_NOT_RENDER", language: "en-US" },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never", sandbox: "readOnly" },
    }],
    ["invalid revision", {
      revision: 0,
      appearance: { theme: "catalyst-dark", language: "en-US" },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never", sandbox: "readOnly" },
    }],
  ])("rejects a settings.updated payload with %s", (_label, payload) => {
    const settings = {
      revision: 1,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
      privacy: { showReasoning: true },
      permissions: { approvalPolicy: "onRequest" as const, sandbox: "workspaceWrite" as const },
    };
    const current = {
      ...initialWorkbenchState(),
      account: { authenticated: true, access: "active" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      settings,
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "settings.updated",
      payload,
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.settings).toBe(settings);
    expect(result.state.resyncRequired).toBe(true);
  });

  it("keeps settings cleared when a late event follows sign-out", () => {
    const initial = {
      ...initialWorkbenchState(),
      account: { authenticated: true, access: "active" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      settings: {
        revision: 1,
        appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
        privacy: { showReasoning: true },
        permissions: { approvalPolicy: "onRequest" as const, sandbox: "workspaceWrite" as const },
      },
    };
    const signedOut = reduceWorkbenchEvent(initial, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });
    const late = reduceWorkbenchEvent(signedOut.state, {
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "settings.updated",
      payload: {
        revision: 2,
        appearance: { theme: "catalyst-dark", language: "en-US" },
        privacy: { showReasoning: false },
        permissions: { approvalPolicy: "never", sandbox: "dangerFullAccess" },
      },
    });

    expect(late.outcome).toBe("applied");
    expect(late.state.account.access).toBe("signedOut");
    expect(late.state.settings).toBeNull();
  });

  it("rejects a malformed settings event after sign-out without restoring state", () => {
    const current = {
      ...initialWorkbenchState(),
      account: { authenticated: false, access: "signedOut" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      settings: null,
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "settings.updated",
      payload: null,
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.account.access).toBe("signedOut");
    expect(result.state.settings).toBeNull();
    expect(result.state.resyncRequired).toBe(true);
  });

  it("does not roll authoritative settings backward on a delayed event", () => {
    const current = {
      ...initialWorkbenchState(),
      account: { authenticated: true, access: "active" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      settings: {
        revision: 3,
        appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
        privacy: { showReasoning: false },
        permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
      },
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 4,
      kind: "settings.updated",
      payload: {
        ...current.settings,
        revision: 2,
        appearance: { theme: "catalyst", language: "zh-CN" },
      },
    });

    expect(result.state.settings).toBe(current.settings);
  });

  it("accepts same-revision authoritative settings without clearing a conflict", () => {
    const current = {
      ...initialWorkbenchState(),
      account: { authenticated: true, access: "active" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      settingsFailure: testFailure("settings_revision_conflict"),
      settings: {
        revision: 2,
        appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
        privacy: { showReasoning: false },
        permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
      },
    };
    const incoming = {
      ...current.settings,
      appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 3,
      kind: "settings.updated",
      payload: incoming,
    });

    expect(result.state.settings).toEqual(incoming);
    expect(result.state.settingsFailure?.code).toBe("settings_revision_conflict");
  });

  it("clears a conflict when a genuinely newer settings revision arrives", () => {
    const current = {
      ...initialWorkbenchState(),
      account: { authenticated: true, access: "active" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      settingsFailure: testFailure("settings_revision_conflict"),
      settings: {
        revision: 2,
        appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
        privacy: { showReasoning: false },
        permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
      },
    };
    const incoming = { ...current.settings, revision: 3 };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 3,
      kind: "settings.updated",
      payload: incoming,
    });

    expect(result.state.settings).toEqual(incoming);
    expect(result.state.settingsFailure).toBeNull();
  });

  it.each([
    ["same", 2],
    ["newer", 3],
  ])("does not complete a local save for a %s-revision settings event", (_label, revision) => {
    const current = {
      ...initialWorkbenchState(),
      account: { authenticated: true, access: "active" as const, capabilities: [] },
      serviceInstanceId: "service-1",
      savingSettings: true,
      settings: {
        revision: 2,
        appearance: { theme: "catalyst-dark" as const, language: "en-US" as const },
        privacy: { showReasoning: false },
        permissions: { approvalPolicy: "never" as const, sandbox: "readOnly" as const },
      },
    };

    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 3,
      kind: "settings.updated",
      payload: { ...current.settings, revision },
    });

    expect(result.state.savingSettings).toBe(true);
  });

  it("requires resync for events from a foreign service instance after restart", () => {
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-new",
      lastSequence: 3,
      accountUsage: {
        rateLimits: { status: "available" as const, primary: { usedPercent: 25 }, secondary: null },
        tokenUsage: { status: "available" as const, lifetimeTokens: 200 },
        points: { status: "unavailable" as const },
      },
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-old",
      sequence: 99,
      revision: 99,
      kind: "account.usageUpdated",
      payload: {
        rateLimits: { status: "available", primary: { usedPercent: 90 }, secondary: null },
        tokenUsage: { status: "available", lifetimeTokens: 1 },
      },
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
    expect(result.state.lastSequence).toBe(state.lastSequence);
    expect(result.state.accountUsage).toBe(state.accountUsage);
  });

  it("clears account usage when an authoritative account event becomes inactive", () => {
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      accountUsage: {
        rateLimits: { status: "available" as const, primary: { usedPercent: 0 }, secondary: null },
        tokenUsage: { status: "available" as const, lifetimeTokens: 0 },
        points: { status: "unavailable" as const },
      },
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: false,
        access: "signedOut",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });

    expect(result.state.accountUsage).toBeNull();
  });

  it("rejects an older account epoch without advancing the event cursor", () => {
    const current = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      account: {
        authenticated: true,
        access: "active" as const,
        accountEpoch: 2,
        authoritySource: "live" as const,
        accountId: "account-b",
        capabilities: [],
      },
    };
    const result = reduceWorkbenchEvent(current, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountEpoch: 1,
        authoritySource: "live",
        accountId: "account-a",
        capabilities: [],
      },
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.account).toBe(current.account);
    expect(result.state.lastSequence).toBe(0);
  });

  it("clears account usage when the active account identity switches", () => {
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      account: {
        authenticated: true,
        access: "active" as const,
        user: { id: "user-old", email: "old@example.com", name: "Old", role: "user" },
        capabilities: [],
      },
      accountUsage: {
        rateLimits: { status: "available" as const, primary: { usedPercent: 0 }, secondary: null },
        tokenUsage: { status: "available" as const, lifetimeTokens: 100 },
        points: { status: "unavailable" as const },
      },
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountEpoch: 1,
        authoritySource: "live",
        accountId: "user-new",
        user: { id: "user-new", email: "new@example.com", name: "New", role: "user" },
        capabilities: [],
      },
    });

    expect(result.state.accountUsage).toBeNull();
  });

  it("clears every account-private projection before exposing a new active identity", () => {
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      account: {
        authenticated: true,
        access: "active" as const,
        accountEpoch: 1,
        authoritySource: "live" as const,
        accountId: "account-a",
        capabilities: [],
      },
      rootState: "ready" as const,
      threads: { "thread-1": thread() },
      threadOrder: ["thread-1"],
      threadMetadata: { "thread-1": { threadId: "thread-1", pinned: true } as never },
      archivedThreads: { "thread-2": { ...thread(), id: "thread-2" } },
      archivedThreadOrder: ["thread-2"],
      activeThreadId: "thread-1",
      projects: { "project-1": { id: "project-1" } as never },
      projectOrder: ["project-1"],
      tasksByProject: { "project-1": [{ id: "task-1" } as never] },
      placements: { "thread-1": { threadId: "thread-1" } as never },
      activeProjectId: "project-1",
      interactions: { "interaction-1": { id: "interaction-1" } as never },
      contextUsageByThread: { "thread-1": { usedTokens: 1 } as never },
      historyRerunBySource: { "thread-1": { phase: "reading" as const } },
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountEpoch: 2,
        authoritySource: "live",
        accountId: "account-b",
        capabilities: [],
      },
    });

    expect(result.outcome).toBe("applied");
    expect(result.state).toMatchObject({
      threads: {},
      threadOrder: [],
      threadMetadata: {},
      archivedThreads: {},
      archivedThreadOrder: [],
      activeThreadId: null,
      projects: {},
      projectOrder: [],
      tasksByProject: {},
      placements: {},
      activeProjectId: null,
      interactions: {},
      contextUsageByThread: {},
      historyRerunBySource: {},
    });
  });

  it("returns a degraded account to ready when live authority recovers", () => {
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      rootState: "degraded" as const,
      account: {
        authenticated: true,
        access: "active" as const,
        accountEpoch: 4,
        authoritySource: "lastKnownGood" as const,
        accountId: "account-a",
        capabilities: [],
      },
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "active",
        accountEpoch: 5,
        authoritySource: "live",
        accountId: "account-a",
        capabilities: [],
      },
    });

    expect(result.outcome).toBe("applied");
    expect(result.state.rootState).toBe("ready");
    expect(result.state.account.authoritySource).toBe("live");
  });

  it("replaces authoritative account usage while preserving explicit zero", () => {
    const state = {
      ...initialWorkbenchState(),
      account: {
        authenticated: true,
        access: "active" as const,
        accountEpoch: 7,
        authoritySource: "live" as const,
        accountId: "account-a",
        capabilities: [],
      },
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.usageUpdated",
      payload: {
        accountEpoch: 7,
        usage: {
          rateLimits: {
            status: "available",
            primary: { usedPercent: 0, resetsAt: 1_783_651_200 },
            secondary: null,
          },
          tokenUsage: { status: "available", lifetimeTokens: 0 },
          points: { status: "unavailable" },
        },
      },
    });

    expect(result.state.accountUsage?.rateLimits).toMatchObject({
      primary: { usedPercent: 0 },
    });
    expect(result.state.accountUsage?.tokenUsage).toMatchObject({ lifetimeTokens: 0 });
  });

  it("requires resync instead of applying usage from an older account epoch", () => {
    const accountBUsage = {
      rateLimits: { status: "available" as const, primary: { usedPercent: 25 }, secondary: null },
      tokenUsage: { status: "available" as const, lifetimeTokens: 200 },
      points: { status: "unavailable" as const },
    };
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      account: {
        authenticated: true,
        access: "active" as const,
        accountEpoch: 2,
        authoritySource: "live" as const,
        accountId: "account-b",
        capabilities: [],
      },
      accountUsage: accountBUsage,
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.usageUpdated",
      payload: {
        accountEpoch: 1,
        usage: {
          rateLimits: {
            status: "available",
            primary: { usedPercent: 90 },
            secondary: null,
          },
          tokenUsage: { status: "available", lifetimeTokens: 1 },
          points: { status: "available", remainingPoints: 900, grantedPoints: 1000, resetsAt: null },
        },
      },
    });

    expect(result.outcome).toBe("resyncRequired");
    expect(result.state.resyncRequired).toBe(true);
    expect(result.state.accountUsage).toBe(accountBUsage);
    expect(result.state.lastSequence).toBe(0);
  });

  it("reconciles a changed thread name even when turns are referentially equal", () => {
    const current = thread();
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
      activeThreadId: "still-active",
    };
    const incoming = { ...current, name: "Renamed", turns: current.turns };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: incoming,
    });

    expect(result.state.threads["thread-1"].name).toBe("Renamed");
    expect(result.state.threads["thread-1"]).not.toBe(current);
    expect(result.state.activeThreadId).toBe("still-active");
  });

  it("does not select a thread.updated replay while no thread is active", () => {
    const result = reduceWorkbenchEvent(initialWorkbenchState(), {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: thread(),
    });

    expect(result.outcome).toBe("applied");
    expect(result.state.threads["thread-1"]).toBeDefined();
    expect(result.state.activeThreadId).toBeNull();
  });

  it("advances only the envelope cursor for a known terminal thread identity", () => {
    const current = thread();
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
      threadMetadata: { "thread-1": { threadId: "thread-1", pinned: true } },
    };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 7,
      kind: "thread.updated",
      payload: { threadId: "thread-1", turnId: "turn-1" },
    });

    expect(result.outcome).toBe("applied");
    expect(result.state.lastSequence).toBe(1);
    expect(result.state.revision).toBe(7);
    expect(result.state.threads).toBe(state.threads);
    expect(result.state.threads["thread-1"]).toBe(current);
    expect(result.state.threadOrder).toBe(state.threadOrder);
    expect(result.state.threadMetadata).toBe(state.threadMetadata);
  });

  it("does not seed an unknown terminal thread identity", () => {
    const result = reduceWorkbenchEvent(initialWorkbenchState(), {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 7,
      kind: "thread.updated",
      payload: { threadId: "unknown-thread", turnId: "turn-1" },
    });

    expect(result.outcome).toBe("applied");
    expect(result.state.lastSequence).toBe(1);
    expect(result.state.threadOrder).toEqual([]);
    expect(result.state.threads).toEqual({});
  });

  it("reconciles changed thread activity times while the chat fold owns turns", () => {
    const current = { ...thread(), updatedAt: 100, recencyAt: 90 };
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
    };
    const incoming = { ...current, updatedAt: 200, recencyAt: 150 };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: incoming,
    });

    expect(result.state.threads["thread-1"].updatedAt).toBe(200);
    expect(result.state.threads["thread-1"].recencyAt).toBe(150);
    expect(result.state.threads["thread-1"]).not.toBe(current);
    expect(result.state.threads["thread-1"].turns).toBe(current.turns);
  });

  it("projects reasoning effort from a thread settings update", () => {
    const current = { ...thread(), reasoningEffort: "high" as const };
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
    };
    const incoming = { ...current, reasoningEffort: "xhigh" as const };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: incoming,
    });

    expect(result.state.threads["thread-1"].reasoningEffort).toBe("xhigh");
    expect(result.state.threads["thread-1"]).not.toBe(current);
  });

  it.each([
    "catalyst:quickstart:industry-research-report",
    "catalyst:meeting:meeting-summary",
  ])("restores the conversation origin from an authoritative thread update: %s", (threadSource) => {
    const current = thread();
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
    };
    const incoming = { ...current, threadSource };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: incoming,
    });

    expect(result.state.threads["thread-1"].threadSource).toBe(threadSource);
    expect(result.state.threads["thread-1"]).not.toBe(current);
  });

  it.each([
    "catalyst:quickstart:industry-research-report",
    "catalyst:ppt-pro",
    "catalyst:meeting:meeting-summary",
  ])("keeps origin through sparse background thread updates: %s", (threadSource) => {
    const current = { ...thread(), threadSource };
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
    };
    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1", sequence: 1, revision: 2,
      kind: "thread.updated",
      payload: { ...current, preview: "updated in background", threadSource: undefined },
    });
    expect(result.state.threads["thread-1"].threadSource).toBe(threadSource);
    expect(result.state.threads["thread-1"].preview).toBe("updated in background");
    expect(result.state.threads["thread-1"].turns).toBe(current.turns);
  });

  it("projects an active Thread settings event to the exact selected model", () => {
    const current = { ...thread(), model: "deepseek/deepseek-v4-flash" };
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
      activeThreadId: "thread-1",
      selectedModelId: "deepseek/deepseek-v4-flash",
      // The selection only follows a model the account can actually reach.
      catalogStatus: "ready" as const,
      providerCatalog: {
        defaultModel: "deepseek/deepseek-v4-pro",
        modelProviders: [{
          id: "deepseek",
          displayName: "DeepSeek",
          selectable: true,
          credentialStatus: "verified" as const,
          models: [
            { id: "deepseek/deepseek-v4-flash", displayName: "V4 Flash", reserved: false },
            { id: "deepseek/deepseek-v4-pro", displayName: "V4 Pro", reserved: false },
          ],
        }],
        searchServices: [],
      },
    };
    const incoming = { ...current, model: "deepseek/deepseek-v4-pro" };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: incoming,
    });

    expect(result.state.threads["thread-1"].model).toBe("deepseek/deepseek-v4-pro");
    expect(result.state.selectedModelId).toBe("deepseek/deepseek-v4-pro");
  });

  it("does not adopt a reserved Thread model as the global selection", () => {
    // PPT Pro's thread arrives on a model the picker withholds. Taking it here
    // left the next new task with no model and a composer that could not send.
    const current = { ...thread(), model: "qwen/qwen3.7-plus" };
    const state = {
      ...initialWorkbenchState(),
      serviceInstanceId: "service-1",
      threads: { "thread-1": current },
      threadOrder: ["thread-1"],
      activeThreadId: "thread-1",
      selectedModelId: "qwen/qwen3.7-plus",
      catalogStatus: "ready" as const,
      providerCatalog: {
        defaultModel: "qwen/qwen3.7-plus",
        modelProviders: [
          {
            id: "qwen",
            displayName: "Qwen",
            selectable: true,
            credentialStatus: "verified" as const,
            models: [{ id: "qwen/qwen3.7-plus", displayName: "Qwen3.7 Plus", reserved: false }],
          },
          {
            id: "openai",
            displayName: "OpenAI",
            selectable: true,
            credentialStatus: "managed" as const,
            models: [{ id: "openai/gpt-5.6-sol", displayName: "GPT-5.6 Sol", reserved: true }],
          },
        ],
        searchServices: [],
      },
    };
    const incoming = { ...current, model: "openai/gpt-5.6-sol" };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.updated",
      payload: incoming,
    });

    // The thread keeps its authoritative model; only the selection refuses it.
    expect(result.state.threads["thread-1"].model).toBe("openai/gpt-5.6-sol");
    expect(result.state.selectedModelId).toBe("qwen/qwen3.7-plus");
  });

  it("removes archived active state and does not synthesize unarchived threads", () => {
    const current = thread();
    const populated = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current, fallback: { ...current, id: "fallback" } },
      threadOrder: ["thread-1", "fallback"],
      activeThreadId: "thread-1",
      placements: {
        "thread-1": { threadId: "thread-1", target: { type: "temporary" as const }, revision: 0, updatedAt: 0 },
      },
      compactingThreadIds: { "thread-1": true as const },
      contextUsageByThread: {
        "thread-1": { activeContextTokens: 1, autoCompactScopeTokens: 1 },
      },
      interactions: {
        pending: {
          id: "pending",
          expiresAtMs: 1_800_000_000_000,
          kind: "commandApproval" as const,
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "item-1",
        },
      },
    };

    const archived = reduceWorkbenchEvent(populated, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.archived",
      payload: { threadId: "thread-1" },
    });
    expect(archived.state.threads["thread-1"]).toBeUndefined();
    expect(archived.state.activeThreadId).toBeNull();
    expect(archived.state.placements["thread-1"]).toBeUndefined();
    expect(archived.state.compactingThreadIds["thread-1"]).toBeUndefined();
    expect(archived.state.contextUsageByThread["thread-1"]).toBeUndefined();
    expect(archived.state.interactions.pending).toBeUndefined();

    const unarchived = reduceWorkbenchEvent(archived.state, {
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "thread.unarchived",
      payload: { threadId: "thread-1" },
    });
    expect(unarchived.state.threads["thread-1"]).toBeUndefined();
  });

  it("keeps the current main-pane thread when a different thread is archived", () => {
    const current = thread();
    const background = { ...current, id: "thread-background" };
    const state = {
      ...initialWorkbenchState(),
      threads: { "thread-1": current, "thread-background": background },
      threadOrder: ["thread-1", "thread-background"],
      activeThreadId: "thread-1",
    };

    const result = reduceWorkbenchEvent(state, {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "thread.archived",
      payload: { threadId: "thread-background" },
    });

    expect(result.state.activeThreadId).toBe("thread-1");
    expect(result.state.threads["thread-1"]).toBe(current);
    expect(result.state.threads["thread-background"]).toBeUndefined();
  });

  it("applies ordered thread events without filtering reasoning", () => {
    const result = reduceWorkbenchEvent(initialWorkbenchState(), event(1));

    expect(result.outcome).toBe("applied");
    expect(result.state.lastSequence).toBe(1);
    expect(
      result.state.threads["thread-1"].turns[0].items[0].reasoningContent,
    ).toEqual(["visible detail"]);
  });

  it("preserves completed item identities while a streaming item folds a delta", () => {
    // Fold-driven: the thread is seeded once, then a live reasoning delta mutates only the streaming
    // item. Sibling completed items must keep their object identity so React can skip re-rendering.
    const initial = event(1);
    initial.payload.turns[0].items.unshift({
      id: "user-1",
      kind: "userMessage",
      state: "completed",
      text: "stable history",
    });
    const first = reduceWorkbenchEvent(initialWorkbenchState(), initial);
    const completedItem = first.state.threads["thread-1"].turns[0].items[0];
    const streamingItem = first.state.threads["thread-1"].turns[0].items[1];

    const second = reduceWorkbenchEvent(first.state, {
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "item/reasoning/textDelta",
      payload: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "reasoning-1",
        delta: "delta",
        contentIndex: 0,
      },
    });

    expect(second.state.threads["thread-1"].turns[0].items[0]).toBe(completedItem);
    expect(second.state.threads["thread-1"].turns[0].items[1]).not.toBe(streamingItem);
  });

  it("suppresses duplicate sequences and requires resync on a gap", () => {
    const first = reduceWorkbenchEvent(initialWorkbenchState(), event(1));
    const duplicate = reduceWorkbenchEvent(first.state, event(1));
    const gap = reduceWorkbenchEvent(first.state, event(3));

    expect(duplicate.outcome).toBe("duplicate");
    expect(duplicate.state).toBe(first.state);
    expect(gap.outcome).toBe("resyncRequired");
    expect(gap.state.resyncRequired).toBe(true);
    expect(gap.state.lastSequence).toBe(1);
  });

  it("reduces account, interaction, and runtime state without raw transport data", () => {
    const account = reduceWorkbenchEvent(initialWorkbenchState(), {
      serviceInstanceId: "service-1",
      sequence: 1,
      revision: 2,
      kind: "account.updated",
      payload: {
        authenticated: true,
        access: "inviteRequired",
        accountEpoch: 1,
        authoritySource: "live",
        capabilities: [],
      },
    });
    const interaction = reduceWorkbenchEvent(account.state, {
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 3,
      kind: "interaction.updated",
      payload: {
        data: [
          {
            id: "interaction-1",
            expiresAtMs: 1_800_000_000_000,
            kind: "commandApproval",
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "item-1",
            command: "cargo test",
          },
        ],
      },
    });
    const degraded = reduceWorkbenchEvent(interaction.state, {
      serviceInstanceId: "service-1",
      sequence: 3,
      revision: 4,
      kind: "runtime.stateChanged",
      payload: { state: "degraded" },
    });

    expect(account.state.rootState).toBe("inviteRequired");
    expect(interaction.state.interactions["interaction-1"].command).toBe(
      "cargo test",
    );
    expect(JSON.stringify(interaction.state)).not.toContain("rpcId");
    expect(degraded.state.rootState).toBe("degraded");
  });
});
