import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { LocalApiError } from "../local-api-error";
import {
  createLocalApiTransport,
  type FetchLike,
} from "./local-api-transport";
import { createAutomationClient } from "./automation-client";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

describe("AutomationClient", () => {
  it("decodes the shared Rust automation recovery fixture", async () => {
    const fixturePath = resolve(
      process.cwd(),
      "../../crates/local-api/tests/fixtures/automation-mutation-recovery-contract.json",
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
    const client = createAutomationClient(createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse(fixture)),
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.listAutomationMutationRecoveries()).resolves.toEqual(fixture);
  });

  it("uses authenticated routes and decodes exact resources", async () => {
    const automationId = `automation_${"a".repeat(32)}`;
    const runId = `run_${"b".repeat(32)}`;
    const recoveryId = `delivery_${"c".repeat(32)}`;
    const draft = {
      name: "Morning research",
      workspace: "D:/work/research",
      prompt: "Summarize overnight changes",
      model: { providerId: "deepseek", modelId: "deepseek-v4-pro" },
      permissionProfileId: "workspace-write",
      privateSkills: ["evidence-draft"],
      timeoutSeconds: 600,
      overlapPolicy: "skip" as const,
      maxConcurrency: 1,
      failurePolicy: { kind: "retry" as const, maxAttempts: 2, backoffSeconds: 30 },
      schedule: {
        kind: "cron" as const,
        expression: "0 8 * * *",
        timezone: "Asia/Shanghai",
      },
    };
    const definition = {
      id: automationId,
      revision: 1,
      paused: false,
      nextRunAtMs: 1_800_000_000_000,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_001,
      draft,
    };
    const run = {
      id: runId,
      automationId,
      definitionRevision: 1,
      attempt: 0,
      state: "queued",
      scheduledForMs: 1_800_000_000_000,
      threadId: null,
      turnId: null,
      errorCode: null,
      createdAtMs: 1_700_000_000_002,
      updatedAtMs: 1_700_000_000_002,
      completedAtMs: null,
    };
    const fetch = vi.fn<FetchLike>(async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (
        path === "/v1/automation-mutation-recoveries"
        && !init?.method
      ) {
        return jsonResponse({
          data: [{ recoveryId, automationId, operation: "create" }],
        });
      }
      if (path.includes("/v1/automation-mutation-recoveries/") || (
        path === "/v1/automation-mutation-recoveries/ack"
        && init?.method === "POST"
      )) return new Response(null, { status: 204 });
      if (path.endsWith("/runs")) return jsonResponse(
        url.searchParams.get("representation") === "page.v1"
          ? { representation: "page.v1", data: [run], nextCursor: null }
          : { data: [run] },
      );
      if (path.endsWith("/run") || path.endsWith("/cancel")) return jsonResponse(run);
      if (path === "/v1/automations" && !init?.method) {
        return jsonResponse(
          url.searchParams.get("representation") === "page.v1"
            ? { representation: "page.v1", data: [definition], nextCursor: null }
            : { data: [definition] },
        );
      }
      return jsonResponse(definition);
    });
    const client = createAutomationClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.listAutomations()).resolves.toEqual({ data: [definition] });
    await expect(client.listAutomationPage()).resolves.toEqual({
      representation: "page.v1",
      data: [definition],
      nextCursor: null,
    });
    await expect(client.listAutomationMutationRecoveries()).resolves.toEqual({
      data: [{ recoveryId, automationId, operation: "create" }],
    });
    await client.acknowledgeAutomationMutationRecovery(
      recoveryId,
      "automation-recovery-ack-1",
    );
    await client.createAutomation(draft, "automation-create-1");
    await client.acknowledgeAutomationMutationDelivery("automation-create-1");
    await client.updateAutomation(
      automationId,
      { expectedRevision: 1, draft },
      "automation-update-1",
    );
    await client.acknowledgeAutomationMutationDelivery("automation-update-1");
    await client.deleteAutomation(
      automationId,
      { expectedRevision: 1 },
      "automation-delete-1",
    );
    await client.acknowledgeAutomationMutationDelivery("automation-delete-1");
    await client.pauseAutomation(
      automationId,
      { expectedRevision: 1 },
      "automation-pause-1",
    );
    await client.acknowledgeAutomationMutationDelivery("automation-pause-1");
    await client.resumeAutomation(
      automationId,
      { expectedRevision: 1 },
      "automation-resume-1",
    );
    await client.acknowledgeAutomationMutationDelivery("automation-resume-1");
    await expect(client.runAutomation(automationId, "automation-run-1")).resolves.toEqual(run);
    await expect(client.listAutomationRuns(automationId, 25)).resolves.toEqual({
      data: [run],
    });
    await expect(client.listAutomationRunsPage(automationId, "runs-cursor", 50))
      .resolves.toEqual({
        representation: "page.v1",
        data: [run],
        nextCursor: null,
      });

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: `${new URL(String(url)).pathname}${new URL(String(url)).search}`,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
    }))).toEqual([
      { path: "/v1/automations", method: "GET", requestId: null },
      {
        path: "/v1/automations?representation=page.v1&pageSize=50",
        method: "GET",
        requestId: null,
      },
      {
        path: "/v1/automation-mutation-recoveries",
        method: "GET",
        requestId: null,
      },
      {
        path: `/v1/automation-mutation-recoveries/${recoveryId}/ack`,
        method: "POST",
        requestId: "automation-recovery-ack-1",
      },
      { path: "/v1/automations", method: "POST", requestId: "automation-create-1" },
      {
        path: "/v1/automation-mutation-recoveries/ack",
        method: "POST",
        requestId: "automation-create-1",
      },
      {
        path: `/v1/automations/${automationId}`,
        method: "PUT",
        requestId: "automation-update-1",
      },
      {
        path: "/v1/automation-mutation-recoveries/ack",
        method: "POST",
        requestId: "automation-update-1",
      },
      {
        path: `/v1/automations/${automationId}`,
        method: "DELETE",
        requestId: "automation-delete-1",
      },
      {
        path: "/v1/automation-mutation-recoveries/ack",
        method: "POST",
        requestId: "automation-delete-1",
      },
      {
        path: `/v1/automations/${automationId}/pause`,
        method: "POST",
        requestId: "automation-pause-1",
      },
      {
        path: "/v1/automation-mutation-recoveries/ack",
        method: "POST",
        requestId: "automation-pause-1",
      },
      {
        path: `/v1/automations/${automationId}/resume`,
        method: "POST",
        requestId: "automation-resume-1",
      },
      {
        path: "/v1/automation-mutation-recoveries/ack",
        method: "POST",
        requestId: "automation-resume-1",
      },
      {
        path: `/v1/automations/${automationId}/run`,
        method: "POST",
        requestId: "automation-run-1",
      },
      {
        path: `/v1/automations/${automationId}/runs?limit=25`,
        method: "GET",
        requestId: null,
      },
      {
        path: `/v1/automations/${automationId}/runs?representation=page.v1&pageSize=50&cursor=runs-cursor`,
        method: "GET",
        requestId: null,
      },
    ]);
  });

  it("keeps a committed definition uncertain when delivery acknowledgement fails", async () => {
    const automationId = `automation_${"a".repeat(32)}`;
    const definition = {
      id: automationId,
      revision: 1,
      paused: false,
      nextRunAtMs: null,
      createdAtMs: 1,
      updatedAtMs: 1,
      draft: {
        name: "Research",
        workspace: "D:/work",
        prompt: "Research",
        model: { providerId: "deepseek", modelId: "deepseek-v4-pro" },
        permissionProfileId: "workspace-write",
        privateSkills: [],
        timeoutSeconds: 60,
        overlapPolicy: "skip" as const,
        maxConcurrency: 1,
        failurePolicy: { kind: "stop" as const },
        schedule: { kind: "once" as const, at: "2030-01-01T00:00:00Z" },
      },
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/automations") return jsonResponse(definition, 201);
      return jsonResponse({
        code: "idempotency_state_lost",
        message: "Delivery acknowledgement is uncertain.",
        action: "Refresh Automations before retrying.",
      }, 409);
    });
    const client = createAutomationClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.createAutomation(
      definition.draft,
      "automation-create-uncertain",
    )).resolves.toEqual(definition);
    await expect(client.acknowledgeAutomationMutationDelivery(
      "automation-create-uncertain",
    )).rejects.toMatchObject({ code: "idempotency_state_lost" });

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects resources containing unknown or unsafe fields", async () => {
    const marker = "DO_NOT_RENDER_AUTOMATION_SECRET";
    const client = createAutomationClient(createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({
        data: [{
          id: `automation_${"a".repeat(32)}`,
          revision: 1,
          paused: false,
          nextRunAtMs: null,
          createdAtMs: 1,
          updatedAtMs: 1,
          draft: {
            name: "Research",
            workspace: "D:/work",
            prompt: "Research",
            model: {
              providerId: "deepseek",
              modelId: "deepseek-v4-pro",
              apiKey: marker,
            },
            permissionProfileId: "workspace-write",
            privateSkills: [],
            timeoutSeconds: 60,
            overlapPolicy: "skip",
            maxConcurrency: 1,
            failurePolicy: { kind: "stop" },
            schedule: { kind: "once", at: "2030-01-01T00:00:00Z" },
          },
        }],
      })),
      origin: "http://127.0.0.1:1420",
    }));

    const error = await client.listAutomations().catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(LocalApiError);
    expect(error).toMatchObject({ code: "response_contract_invalid" });
    expect(String(error)).not.toContain(marker);
  });

  it("rejects unknown fields in the page representation", async () => {
    const client = createAutomationClient(createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({
        representation: "page.v1",
        data: [],
        nextCursor: null,
        total: 1,
      })),
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.listAutomationPage()).rejects.toMatchObject({
      code: "response_contract_invalid",
    });
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
