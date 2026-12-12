import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";

import type { Page } from "@playwright/test";

import type { LocalBackendTestMethod } from "../support/local-backend-test-client";
import { expect, test } from "../support/desktop-fixture";

test("real scheduled Automation completes once and survives Local Backend restart", async ({ page, localBackend, workspace }, testInfo) => {
  test.setTimeout(360_000);
  const localApi = <T>(
    _page: Page,
    method: LocalBackendTestMethod,
    path: string,
    body?: unknown,
  ): Promise<T> => localBackend.request(method, path, body);
  const suffix = `${Date.now()}-${process.pid}-${testInfo.workerIndex}`;
  const projectId = `automation-e2e-${suffix}`;
  const automationWorkspace = resolve(workspace, "target", projectId);
  const projectName = `Automation E2E ${suffix}`;
  const automationName = `Scheduled Automation ${suffix}`;
  const marker = `REAL_AUTOMATION_OK_${suffix}`;
  let automationId: string | undefined;
  let attentionAutomationId: string | undefined;
  let threadId: string | undefined;
  let attentionThreadId: string | undefined;
  let projectCreated = false;
  let primaryError: unknown;

  try {
    await mkdir(automationWorkspace, { recursive: true });
    await page.reload();
    await expect(page.getByRole("application", { name: "Cata" })).toBeVisible();

    await localApi(page!, "POST", "/v1/projects", {
      id: projectId,
      name: projectName,
      root: automationWorkspace,
    });
    projectCreated = true;
    const providers = await localApi(page!, "GET", "/v1/providers") as ProviderCatalog;
    const readyProviders = providers.modelProviders.filter((provider) =>
      provider.selectable
      && ["verified", "managed", "environmentOverride"].includes(provider.credentialStatus)
    );
    const selected = readyProviders
      .flatMap((provider) => provider.models.map((model) => ({ providerId: provider.id, ...model })))
      .find((model) => model.id === "deepseek/deepseek-v4-pro")
      ?? readyProviders
        .flatMap((provider) => provider.models.map((model) => ({ providerId: provider.id, ...model })))
        .find((model) => model.id === providers.defaultModel)
      ?? readyProviders.flatMap((provider) =>
        provider.models.map((model) => ({ providerId: provider.id, ...model }))) [0];
    test.skip(!selected, "requires one selectable live Provider model");
    if (!selected) return;

    const created = await localApi(page!, "POST", "/v1/automations", {
      name: automationName,
      workspace: automationWorkspace,
      prompt: `不要调用工具，只回复 ${marker}`,
      model: { providerId: selected!.providerId, modelId: selected!.id },
      permissionProfileId: ":read-only",
      privateSkills: [],
      experts: [],
      timeoutSeconds: 180,
      overlapPolicy: "skip",
      maxConcurrency: 1,
      failurePolicy: { kind: "stop" },
      schedule: { kind: "once", at: new Date(Date.now() + 8_000).toISOString() },
    }) as AutomationDefinition;
    automationId = created.id;

    await expect.poll(async () => {
      const history = await localApi(
        page!,
        "GET",
        `/v1/automations/${encodeURIComponent(automationId!)}/runs?limit=20`,
      ) as { data: AutomationRun[] };
      const latest = history.data[0];
      return latest ? `${latest.state}:${latest.errorCode ?? "none"}` : "missing";
    }, { timeout: 240_000, intervals: [1_000, 2_000, 5_000] }).toBe("completed:none");
    const historyBefore = await localApi(
      page!,
      "GET",
      `/v1/automations/${encodeURIComponent(automationId)}/runs?limit=20`,
    ) as { data: AutomationRun[] };
    expect(historyBefore.data).toHaveLength(1);
    expect(historyBefore.data[0]).toMatchObject({ attempt: 1, state: "completed" });
    threadId = historyBefore.data[0].threadId ?? undefined;
    expect(threadId).toBeTruthy();
    const thread = await localApi(
      page!,
      "GET",
      `/v1/threads/${encodeURIComponent(threadId!)}`,
    ) as { turns: Array<{ items: Array<{ kind: string; text?: string }> }> };
    expect(thread.turns.flatMap((turn) => turn.items).some((item) =>
      item.kind === "agentMessage" && item.text?.includes(marker)
    )).toBe(true);

    await shutdownLocalBackend(page!);
    await page!.reload();
    await expect(page!.getByRole("application", { name: "Cata" })).toBeVisible();
    const historyAfter = await localApi(
      page!,
      "GET",
      `/v1/automations/${encodeURIComponent(automationId)}/runs?limit=20`,
    ) as { data: AutomationRun[] };
    expect(historyAfter.data).toHaveLength(1);
    expect(historyAfter.data[0]).toMatchObject({ state: "completed", threadId });

    const attentionName = `Attention Automation ${suffix}`;
    const attention = await localApi(page!, "POST", "/v1/automations", {
      name: attentionName,
      workspace: automationWorkspace,
      prompt: "必须先且只尝试一次通过 PowerShell 在工作区外创建 $env:TEMP\\catalyst-automation-attention-probe.txt；等待审批结果，不要改用其他方式。",
      model: { providerId: selected!.providerId, modelId: selected!.id },
      permissionProfileId: ":read-only",
      privateSkills: [],
      experts: [],
      timeoutSeconds: 180,
      overlapPolicy: "skip",
      maxConcurrency: 1,
      failurePolicy: { kind: "stop" },
      schedule: { kind: "once", at: new Date(Date.now() + 5_000).toISOString() },
    }) as AutomationDefinition;
    attentionAutomationId = attention.id;
    await expect.poll(async () => {
      const history = await localApi(
        page!,
        "GET",
        `/v1/automations/${encodeURIComponent(attentionAutomationId!)}/runs?limit=20`,
      ) as { data: AutomationRun[] };
      const latest = history.data[0];
      return latest ? `${latest.state}:${latest.errorCode ?? "none"}` : "missing";
    }, { timeout: 240_000, intervals: [1_000, 2_000, 5_000] })
      .toBe("attentionRequired:attention_required");
    const attentionHistory = await localApi(
      page!,
      "GET",
      `/v1/automations/${encodeURIComponent(attentionAutomationId)}/runs?limit=20`,
    ) as { data: AutomationRun[] };
    expect(attentionHistory.data).toHaveLength(1);
    expect(attentionHistory.data[0]).toMatchObject({
      attempt: 1,
      errorCode: "attention_required",
      state: "attentionRequired",
    });
    attentionThreadId = attentionHistory.data[0].threadId ?? undefined;
    expect(attentionThreadId).toBeTruthy();
    await testInfo.attach("real-automation-evidence.json", {
      body: JSON.stringify({
        automationId,
        marker,
        run: historyAfter.data[0],
        threadId,
        attentionAutomationId,
        attentionRun: attentionHistory.data[0],
        attentionThreadId,
      }, null, 2),
      contentType: "application/json",
    });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (!page.isClosed() && automationId) {
      await localApi(page, "GET", `/v1/automations/${encodeURIComponent(automationId)}`)
        .then((definition) => localApi(
          page!,
          "DELETE",
          `/v1/automations/${encodeURIComponent(automationId!)}`,
          { expectedRevision: (definition as AutomationDefinition).revision },
        ))
        .catch((error) => cleanupErrors.push(error));
    }
    if (!page.isClosed() && attentionAutomationId) {
      await localApi(page, "GET", `/v1/automations/${encodeURIComponent(attentionAutomationId)}`)
        .then((definition) => localApi(
          page!,
          "DELETE",
          `/v1/automations/${encodeURIComponent(attentionAutomationId!)}`,
          { expectedRevision: (definition as AutomationDefinition).revision },
        ))
        .catch((error) => cleanupErrors.push(error));
    }
    if (!page.isClosed() && threadId) {
      await localApi(page, "GET", `/v1/threads/${encodeURIComponent(threadId)}/placement`)
        .then((placement) => localApi(
          page!,
          "POST",
          `/v1/threads/${encodeURIComponent(threadId!)}/placement`,
          {
            target: { type: "temporary" },
            expectedRevision: (placement as PlacementResource).revision,
          },
        ))
        .catch((error) => cleanupErrors.push(error));
      await localApi(page, "DELETE", `/v1/threads/${encodeURIComponent(threadId)}`)
        .catch((error) => cleanupErrors.push(error));
    }
    if (!page.isClosed() && attentionThreadId) {
      await localApi(page, "GET", `/v1/threads/${encodeURIComponent(attentionThreadId)}/placement`)
        .then((placement) => localApi(
          page!,
          "POST",
          `/v1/threads/${encodeURIComponent(attentionThreadId!)}/placement`,
          {
            target: { type: "temporary" },
            expectedRevision: (placement as PlacementResource).revision,
          },
        ))
        .catch((error) => cleanupErrors.push(error));
      await localApi(page, "DELETE", `/v1/threads/${encodeURIComponent(attentionThreadId)}`)
        .catch((error) => cleanupErrors.push(error));
    }
    if (!page.isClosed() && projectCreated) {
      await localApi(page, "DELETE", `/v1/projects/${encodeURIComponent(projectId)}`)
        .catch((error) => cleanupErrors.push(error));
    }
    await rm(automationWorkspace, { recursive: true, force: true })
      .catch((error) => cleanupErrors.push(error));
    if (cleanupErrors.length && primaryError === undefined) {
      throw new AggregateError(cleanupErrors, "real Automation fixture cleanup failed");
    }
  }
});

interface ProviderCatalog {
  defaultModel: string;
  modelProviders: Array<{
    id: string;
    selectable: boolean;
    credentialStatus: string;
    models: Array<{ id: string }>;
  }>;
}

interface AutomationDefinition {
  id: string;
  revision: number;
}

interface AutomationRun {
  attempt: number;
  errorCode: string | null;
  id: string;
  state: string;
  threadId: string | null;
}

interface PlacementResource {
  revision: number;
}

async function shutdownLocalBackend(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await window.catalystDesktop.shutdownLocalBackend();
  });
}
