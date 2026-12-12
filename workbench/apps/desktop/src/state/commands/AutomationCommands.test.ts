import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type {
  AutomationDefinition,
  AutomationDraft,
  AutomationMutationRecoveryListResource,
  AutomationRun,
} from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { LocalApiError } from "../../local-backend/local-api-error";
import { createWorkbenchStore } from "../workbench-store";
import { AutomationCommands } from "./AutomationCommands";
import { MutationCoordinator } from "./mutation-coordinator";

const definition = {
  id: `automation_${"a".repeat(32)}`,
  revision: 1,
  paused: false,
  nextRunAtMs: 1_800_000_000_000,
  createdAtMs: 1,
  updatedAtMs: 1,
  draft: {
    name: "Morning research",
    workspace: "D:/work/alpha",
    prompt: "Summarize changes",
    model: { providerId: "deepseek", modelId: "deepseek-v4-pro" },
    permissionProfileId: "workspace-write",
    privateSkills: [],
    timeoutSeconds: 600,
    overlapPolicy: "skip",
    maxConcurrency: 1,
    failurePolicy: { kind: "stop" },
    schedule: {
      kind: "cron",
      expression: "0 8 * * *",
      timezone: "Asia/Shanghai",
    },
  },
} satisfies AutomationDefinition;

const run = {
  id: `run_${"b".repeat(32)}`,
  automationId: definition.id,
  definitionRevision: 1,
  attempt: 1,
  state: "queued",
  scheduledForMs: 2,
  threadId: null,
  turnId: null,
  errorCode: null,
  createdAtMs: 2,
  updatedAtMs: 2,
  completedAtMs: null,
} satisfies AutomationRun;

describe("AutomationCommands", () => {
  it("projects the shared automation recovery fixture before acknowledging", async () => {
    const fixturePath = resolve(
      process.cwd(),
      "../../crates/local-api/tests/fixtures/automation-mutation-recovery-contract.json",
    );
    const fixture = JSON.parse(
      readFileSync(fixturePath, "utf8"),
    ) as AutomationMutationRecoveryListResource;
    let store!: ReturnType<typeof createWorkbenchStore>;
    const acknowledgeAutomationMutationRecovery = vi.fn(async (recoveryId: string) => {
      expect(recoveryId).toBe(fixture.data[0]?.recoveryId);
      expect(store.getState().automation.definitions[definition.id]).toEqual(definition);
    });
    const setupResult = setup({
      acknowledgeAutomationMutationRecovery,
      listAutomations: vi.fn(async () => ({ data: [definition] })),
      listAutomationMutationRecoveries: vi.fn(async () => fixture),
    });
    store = setupResult.store;

    await setupResult.commands.refreshAutomations();

    expect(store.getState().automation.order).toEqual([definition.id]);
    expect(acknowledgeAutomationMutationRecovery).toHaveBeenCalledWith(
      fixture.data[0]?.recoveryId,
      "automation-recovery-ack-request-1",
    );
  });

  it("owns optional refresh errors without degrading the ready shell", async () => {
    const { commands, store } = setup({
      listAutomations: vi.fn(async () => {
        throw new LocalApiError(503, {
          code: "automation_unavailable",
          message: "Automation unavailable.",
          action: "Restart Cata and retry.",
          retryable: true,
          diagnostic: {
            source: "local-core",
            rawCode: "AUTOMATION_DB_UNAVAILABLE",
            rawMessage: "Automation database could not be opened.",
            rawAction: "Restart the local service.",
          },
        });
      }),
    });
    store.setState({ rootState: "ready" });

    await expect(commands.refreshAutomations()).rejects.toMatchObject({
      code: "automation_unavailable",
    });

    expect(store.getState()).toMatchObject({
      rootState: "ready",
      automation: { refreshing: false, failure: {
        status: 503,
        code: "automation_unavailable",
        message: "自动化功能暂时不可用。",
        action: "请重启 Cata；服务恢复后，刷新自动化并重试。",
        retryable: true,
        diagnostic: {
          source: "local-core",
          rawCode: "AUTOMATION_DB_UNAVAILABLE",
          rawMessage: "Automation database could not be opened.",
          rawAction: "Restart the local service.",
        },
      } },
    });
  });

  it("commits only the latest refresh in the active authority epoch", async () => {
    const first = deferred<{ data: AutomationDefinition[] }>();
    const second = deferred<{ data: AutomationDefinition[] }>();
    const listAutomations = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { commands, store } = setup({ listAutomations });

    const stale = commands.refreshAutomations();
    const latest = commands.refreshAutomations();
    second.resolve({ data: [{ ...definition, revision: 2 }] });
    await latest;
    first.resolve({ data: [definition] });
    await stale;

    expect(store.getState().automation.definitions[definition.id]?.revision).toBe(2);
  });

  it("projects authoritative state before acknowledging and reconciling recovery", async () => {
    const recoveryId = `delivery_${"c".repeat(32)}`;
    const createAutomation = vi.fn(async (
      _draft: AutomationDraft,
      _requestId: string,
    ) => definition);
    let store!: ReturnType<typeof createWorkbenchStore>;
    const acknowledgeAutomationMutationDelivery = vi.fn()
      .mockImplementationOnce(async () => {
        expect(store.getState().automation.definitions[definition.id]).toEqual(definition);
        throw new LocalApiError(409, {
          code: "idempotency_state_lost",
          message: "Delivery acknowledgement is uncertain.",
        });
      })
      .mockResolvedValue(undefined);
    const acknowledgeAutomationMutationRecovery = vi.fn(async () => {
      expect(store.getState().automation.definitions[definition.id]).toEqual(definition);
    });
    const setupResult = setup({
      acknowledgeAutomationMutationDelivery,
      acknowledgeAutomationMutationRecovery,
      createAutomation,
      listAutomations: vi.fn(async () => ({ data: [definition] })),
      listAutomationMutationRecoveries: vi.fn(async () => ({
        data: [{
          recoveryId,
          automationId: definition.id,
          operation: "create" as const,
        }],
      })),
    });
    store = setupResult.store;

    await expect(setupResult.commands.createAutomation(definition.draft))
      .rejects.toMatchObject({ code: "idempotency_state_lost" });
    await expect(setupResult.commands.createAutomation(definition.draft))
      .rejects.toMatchObject({ code: "idempotency_state_lost" });

    await setupResult.commands.refreshAutomations();
    await expect(setupResult.commands.createAutomation(definition.draft))
      .resolves.toEqual(definition);

    expect(acknowledgeAutomationMutationRecovery).toHaveBeenCalledWith(
      recoveryId,
      "automation-recovery-ack-request-1",
    );
    expect(createAutomation.mock.calls.map((call) => call[1])).toEqual([
      "automation-create-request-1",
      "automation-create-request-2",
    ]);
    expect(acknowledgeAutomationMutationDelivery.mock.calls.map(
      (call) => call[0],
    )).toEqual([
      "automation-create-request-1",
      "automation-create-request-2",
    ]);
  });

  it("proves delete recovery with a direct 404 before acknowledging", async () => {
    const recoveryId = `delivery_${"e".repeat(32)}`;
    const acknowledgeAutomationMutationRecovery = vi.fn(async () => undefined);
    const { commands } = setup({
      acknowledgeAutomationMutationRecovery,
      listAutomationMutationRecoveries: vi.fn(async () => ({
        data: [{ recoveryId, automationId: definition.id, operation: "delete" as const }],
      })),
      readAutomation: vi.fn(async () => {
        throw new LocalApiError(404, {
          code: "automation_not_found",
          message: "Automation not found.",
        });
      }),
    });

    await commands.refreshAutomations();

    expect(acknowledgeAutomationMutationRecovery).toHaveBeenCalledWith(
      recoveryId,
      "automation-recovery-ack-request-1",
    );
  });

  it("does not expose or acknowledge A recoveries while B is active", async () => {
    const aRecoveryId = `delivery_${"c".repeat(32)}`;
    const bDefinition = {
      ...definition,
      id: `automation_${"d".repeat(32)}`,
      draft: { ...definition.draft, name: "B automation" },
    };
    const firstARecoveries = deferred<{
      data: Array<{
        recoveryId: string;
        automationId: string;
        operation: "create";
      }>;
    }>();
    let owner: "A" | "B" = "A";
    const acknowledgeAutomationMutationRecovery = vi.fn(async () => {});
    const listAutomations = vi.fn(async () => ({
      data: owner === "A" ? [definition] : [bDefinition],
    }));
    const listAutomationMutationRecoveries = vi.fn()
      .mockReturnValueOnce(firstARecoveries.promise)
      .mockImplementation(async () => ({
        data: owner === "A"
          ? [{
              recoveryId: aRecoveryId,
              automationId: definition.id,
              operation: "create" as const,
            }]
          : [],
      }));
    const { commands, store } = setup({
      acknowledgeAutomationMutationRecovery,
      listAutomations,
      listAutomationMutationRecoveries,
    });

    const staleARefresh = commands.refreshAutomations();
    commands.invalidate();
    owner = "B";
    store.setState({
      account: {
        accountEpoch: 2,
        accountId: "account-b",
        authenticated: true,
        access: "active",
        capabilities: [],
      },
    });
    firstARecoveries.resolve({
      data: [{
        recoveryId: aRecoveryId,
        automationId: definition.id,
        operation: "create",
      }],
    });
    await staleARefresh;
    await commands.refreshAutomations();

    expect(store.getState().automation.order).toEqual([bDefinition.id]);
    expect(acknowledgeAutomationMutationRecovery).not.toHaveBeenCalled();

    commands.invalidate();
    owner = "A";
    store.setState({
      account: {
        accountEpoch: 3,
        accountId: "account-a",
        authenticated: true,
        access: "active",
        capabilities: [],
      },
    });
    await commands.refreshAutomations();

    expect(store.getState().automation.order).toEqual([definition.id]);
    expect(acknowledgeAutomationMutationRecovery).toHaveBeenCalledWith(
      aRecoveryId,
      "automation-recovery-ack-request-1",
    );
  });

  it("reuses an uncertain request ID but releases it after acknowledgement", async () => {
    const createAutomation = vi.fn(async (
      _draft: AutomationDraft,
      _requestId: string,
    ) => definition);
    let store!: ReturnType<typeof createWorkbenchStore>;
    const acknowledgeAutomationMutationDelivery = vi.fn()
      .mockImplementationOnce(async () => {
        expect(store.getState().automation.definitions[definition.id]).toEqual(definition);
        throw new LocalApiError(503, {
          code: "automation_unavailable",
          message: "Acknowledgement response was lost.",
        });
      })
      .mockResolvedValue(undefined);
    const setupResult = setup({
      acknowledgeAutomationMutationDelivery,
      createAutomation,
    });
    store = setupResult.store;

    await expect(setupResult.commands.createAutomation(definition.draft))
      .rejects.toMatchObject({ code: "automation_unavailable" });
    await setupResult.commands.createAutomation(definition.draft);
    await setupResult.commands.createAutomation(definition.draft);

    expect(createAutomation.mock.calls.map((call) => call[1])).toEqual([
      "automation-create-request-1",
      "automation-create-request-1",
      "automation-create-request-2",
    ]);
    expect(acknowledgeAutomationMutationDelivery.mock.calls.map(
      (call) => call[0],
    )).toEqual([
      "automation-create-request-1",
      "automation-create-request-1",
      "automation-create-request-2",
    ]);
  });

  it("bounds synchronous create pins to the newest 50 definitions", async () => {
    let ordinal = 0;
    const createAutomation = vi.fn(async () => {
      const current = ordinal++;
      return {
        ...definition,
        id: `automation_${current.toString(16).padStart(32, "0")}`,
        createdAtMs: current,
        updatedAtMs: current,
      };
    });
    const { commands, store } = setup({
      createAutomation,
      listAutomationPage: vi.fn(async () => ({
        representation: "page.v1" as const,
        data: [],
        nextCursor: null,
      })),
    });
    await commands.refreshAutomations();

    for (let index = 0; index < 75; index += 1) {
      await commands.createAutomation(definition.draft);
    }

    expect(createAutomation).toHaveBeenCalledTimes(75);
    expect(store.getState().automation.order).toHaveLength(50);
    expect(store.getState().automation.order[0]).toBe(`automation_${(74).toString(16).padStart(32, "0")}`);
    expect(store.getState().automation.definitions[`automation_${(24).toString(16).padStart(32, "0")}`])
      .toBeUndefined();
    expect(store.getState().automation.definitions[`automation_${(25).toString(16).padStart(32, "0")}`])
      .toBeDefined();
  });

  it("does not let an event recovery release an in-flight mutation request ID", async () => {
    const recoveryId = `delivery_${"c".repeat(32)}`;
    const firstResponse = deferred<AutomationDefinition>();
    const createAutomation = vi.fn(async (
      _draft: AutomationDraft,
      _requestId: string,
    ): Promise<AutomationDefinition> => definition)
      .mockReturnValueOnce(firstResponse.promise)
      .mockResolvedValueOnce(definition);
    const acknowledgeAutomationMutationDelivery = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "automation_unavailable",
        message: "Acknowledgement response was lost.",
      }))
      .mockResolvedValueOnce(undefined);
    const acknowledgeAutomationMutationRecovery = vi.fn(async () => {});
    const { commands, store } = setup({
      acknowledgeAutomationMutationDelivery,
      acknowledgeAutomationMutationRecovery,
      createAutomation,
      listAutomations: vi.fn(async () => ({ data: [definition] })),
      listAutomationMutationRecoveries: vi.fn(async () => ({
        data: [{
          recoveryId,
          automationId: definition.id,
          operation: "create" as const,
        }],
      })),
    });

    const firstMutation = commands.createAutomation(definition.draft);
    await vi.waitFor(() => expect(createAutomation).toHaveBeenCalledOnce());

    const refresh = vi.spyOn(commands, "refreshAutomations");
    commands.acceptAppliedEvents([automationEvent(1)]);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    await refresh.mock.results[0]!.value;

    expect(store.getState().automation.definitions[definition.id]).toEqual(definition);
    expect(acknowledgeAutomationMutationRecovery).not.toHaveBeenCalled();

    firstResponse.resolve(definition);
    await expect(firstMutation).rejects.toMatchObject({
      code: "automation_unavailable",
    });
    await expect(commands.createAutomation(definition.draft))
      .resolves.toEqual(definition);

    expect(createAutomation.mock.calls.map((call) => call[1])).toEqual([
      "automation-create-request-1",
      "automation-create-request-1",
    ]);
    expect(acknowledgeAutomationMutationDelivery).toHaveBeenCalledTimes(2);
  });

  it("does not reconcile a mutation that starts while recovery acknowledgement is pending", async () => {
    const recoveryId = `delivery_${"d".repeat(32)}`;
    const recoveryAcknowledgement = deferred<void>();
    const firstResponse = deferred<AutomationDefinition>();
    const createAutomation = vi.fn(async (
      _draft: AutomationDraft,
      _requestId: string,
    ): Promise<AutomationDefinition> => definition)
      .mockReturnValueOnce(firstResponse.promise)
      .mockResolvedValueOnce(definition);
    const acknowledgeAutomationMutationDelivery = vi.fn()
      .mockRejectedValueOnce(new LocalApiError(503, {
        code: "automation_unavailable",
        message: "Acknowledgement response was lost.",
      }))
      .mockResolvedValueOnce(undefined);
    const acknowledgeAutomationMutationRecovery = vi.fn(
      () => recoveryAcknowledgement.promise,
    );
    const { commands } = setup({
      acknowledgeAutomationMutationDelivery,
      acknowledgeAutomationMutationRecovery,
      createAutomation,
      listAutomations: vi.fn(async () => ({ data: [definition] })),
      listAutomationMutationRecoveries: vi.fn(async () => ({
        data: [{
          recoveryId,
          automationId: definition.id,
          operation: "create" as const,
        }],
      })),
    });

    const refresh = commands.refreshAutomations();
    await vi.waitFor(() => expect(acknowledgeAutomationMutationRecovery).toHaveBeenCalledOnce());
    const firstMutation = commands.createAutomation(definition.draft);
    await vi.waitFor(() => expect(createAutomation).toHaveBeenCalledOnce());

    recoveryAcknowledgement.resolve();
    await refresh;
    firstResponse.resolve(definition);
    await expect(firstMutation).rejects.toMatchObject({
      code: "automation_unavailable",
    });
    await expect(commands.createAutomation(definition.draft))
      .resolves.toEqual(definition);

    expect(createAutomation.mock.calls.map((call) => call[1])).toEqual([
      "automation-create-request-1",
      "automation-create-request-1",
    ]);
    expect(acknowledgeAutomationMutationDelivery).toHaveBeenCalledTimes(2);
  });

  it("locks mutations, commits state, and loads run history", async () => {
    const pending = deferred<AutomationDefinition>();
    const pauseAutomation = vi.fn(() => pending.promise);
    const runAutomation = vi.fn(async () => run);
    const listAutomationRuns = vi.fn(async () => ({ data: [run] }));
    const { commands, store } = setup({
      pauseAutomation,
      runAutomation,
      listAutomationRuns,
    });

    const pause = commands.pauseAutomation(definition.id, 1);
    await expect(commands.runAutomation(definition.id)).rejects.toMatchObject({
      code: "request_in_flight",
    });
    pending.resolve({ ...definition, revision: 2, paused: true });
    await pause;
    await commands.runAutomation(definition.id);
    await commands.loadAutomationRuns(definition.id);

    expect(store.getState().automation.definitions[definition.id]).toMatchObject({
      revision: 2,
      paused: true,
    });
    expect(store.getState().automation.runsByDefinition[definition.id]).toEqual([
      run,
    ]);
    expect(store.getState().automation.mutationById).toEqual({});
  });

  it("clears an invalidated mutation marker before the old request settles", async () => {
    const pending = deferred<AutomationDefinition>();
    const { commands, store } = setup({
      pauseAutomation: vi.fn(() => pending.promise),
    });
    const request = commands.pauseAutomation(definition.id, 1);
    expect(store.getState().automation.mutationById[definition.id]).toBe("pause");

    commands.invalidate();
    expect(store.getState().automation.mutationById).toEqual({});
    pending.resolve({ ...definition, revision: 2, paused: true });
    await expect(request).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });
    expect(store.getState().automation.mutationById).toEqual({});
  });

  it("clears the refresh busy flag during invalidation", () => {
    const { commands, store } = setup({});
    store.setState((s) => ({ automation: { ...s.automation, refreshing: true } }));

    commands.invalidate();

    expect(store.getState().automation.refreshing).toBe(false);
  });

  it("commits only the newest automation history read", async () => {
    const older = deferred<{ data: AutomationRun[] }>();
    const newer = deferred<{ data: AutomationRun[] }>();
    const newerRun = { ...run, id: `run_${"c".repeat(32)}` };
    const { commands, store } = setup({
      listAutomationRuns: vi.fn()
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise),
    });
    store.setState((s) => ({ automation: { ...s.automation, definitions: { [definition.id]: definition } } }));

    const stale = commands.loadAutomationRuns(definition.id);
    const latest = commands.loadAutomationRuns(definition.id);
    newer.resolve({ data: [newerRun] });
    await latest;
    older.resolve({ data: [run] });
    await stale;

    expect(store.getState().automation.runsByDefinition[definition.id])
      .toEqual([newerRun]);
  });

  it("keeps a selected definition accessible while paging through 251 newest-first definitions", async () => {
    const definitions = Array.from({ length: 251 }, (_, index) => ({
      ...definition,
      id: `automation-${index}`,
      createdAtMs: 251 - index,
      draft: { ...definition.draft, name: `Automation ${index}` },
    }));
    const listAutomationPage = vi.fn(async (cursor?: string) => {
      const ordinal = cursor ? Number(cursor.split("-").at(-1)) : 0;
      const data = definitions.slice(ordinal * 50, ordinal * 50 + 50);
      return {
        representation: "page.v1" as const,
        data,
        nextCursor: ordinal * 50 + data.length < definitions.length
          ? `definitions-${ordinal + 1}`
          : null,
      };
    });
    const { commands, store } = setup({
      listAutomationPage,
      listAutomationRunsPage: vi.fn(async () => ({
        representation: "page.v1" as const,
        data: [],
        nextCursor: null,
      })),
      readAutomation: vi.fn(async (id: string) => definitions.find((item) => item.id === id)!),
    });

    await commands.refreshAutomations();
    expect(listAutomationPage).toHaveBeenCalledTimes(1);
    expect(store.getState().automation.order).toHaveLength(50);
    await commands.loadAutomationRuns(definitions[0].id);
    for (let page = 1; page < 6; page += 1) await commands.loadMoreAutomations();

    expect(listAutomationPage).toHaveBeenCalledTimes(6);
    expect(store.getState().automation.definitions[definitions[0].id]).toEqual(definitions[0]);
    expect(store.getState().automation.definitions[definitions[1].id]).toBeUndefined();
    expect(store.getState().automation.definitions[definitions[250].id]).toEqual(definitions[250]);
    expect(store.getState().automation).toMatchObject({
      definitionsCapped: true,
      definitionsHasMore: false,
    });

    await commands.refreshAutomations();
    expect(store.getState().automation.order.slice(0, 2)).toEqual([
      definitions[0].id,
      definitions[1].id,
    ]);
    expect(store.getState().automation.definitionsCapped).toBe(false);
    expect(store.getState().automation.definitions[definitions[250].id]).toBeUndefined();
  });

  it("bounds run retention to five pages per definition and ten pages globally", async () => {
    const definitions = ["a", "c", "d"].map((hex) => ({
      ...definition,
      id: `automation_${hex.repeat(32)}`,
      draft: { ...definition.draft, name: `Automation ${hex}` },
    }));
    const listAutomationRunsPage = vi.fn(async (
      automationId: string,
      cursor?: string,
    ) => {
      const ordinal = cursor ? Number(cursor.split("-").at(-1)) + 1 : 1;
      return {
        representation: "page.v1" as const,
        data: [{
          ...run,
          id: `run_${String(ordinal).repeat(32)}`,
          automationId,
        }],
        nextCursor: ordinal < 5 ? `cursor-${ordinal}` : null,
      };
    });
    const { commands, store } = setup({
      listAutomationPage: vi.fn(async () => ({
        representation: "page.v1" as const,
        data: definitions,
        nextCursor: null,
      })),
      listAutomationRunsPage,
    });
    await commands.refreshAutomations();

    for (const item of definitions) {
      await commands.loadAutomationRuns(item.id);
      for (let page = 1; page < 5; page += 1) {
        await commands.loadMoreAutomationRuns(item.id);
      }
    }

    expect(listAutomationRunsPage).toHaveBeenCalledTimes(15);
    expect(store.getState().automation.runsByDefinition[definitions[0].id]).toBeUndefined();
    expect(store.getState().automation.runsByDefinition[definitions[1].id]).toHaveLength(5);
    expect(store.getState().automation.runsByDefinition[definitions[2].id]).toHaveLength(5);
  });

  it("repartitions two full run pages after an insert without dropping a boundary item", async () => {
    const history = Array.from({ length: 100 }, (_, index) => ({
      ...run,
      id: `run-${index}`,
      createdAtMs: 100 - index,
    }));
    const inserted = { ...run, id: "run-inserted", createdAtMs: 101 };
    const { commands, store } = setup({
      listAutomationRunsPage: vi.fn(async (_automationId, cursor?: string) => ({
        representation: "page.v1" as const,
        data: cursor ? history.slice(50) : history.slice(0, 50),
        nextCursor: cursor ? null : "runs-page-2",
      })),
      runAutomation: vi.fn(async () => inserted),
    });
    store.setState((s) => ({ automation: { ...s.automation, definitions: { [definition.id]: definition } } }));

    await commands.loadAutomationRuns(definition.id);
    await commands.loadMoreAutomationRuns(definition.id);
    await commands.runAutomation(definition.id);

    const retained = store.getState().automation.runsByDefinition[definition.id];
    expect(retained).toHaveLength(101);
    expect(new Set(retained.map((item) => item.id)).size).toBe(101);
    expect(retained.map((item) => item.id)).toContain("run-49");
    expect(retained.map((item) => item.id)).toContain("run-50");
  });

  it("reloads authoritative first-page runs when an insert crosses a retained cursor boundary", async () => {
    const history = Array.from({ length: 250 }, (_, index) => ({
      ...run,
      id: `run-${index}`,
      createdAtMs: 250 - index,
    }));
    const inserted = { ...run, id: "run-inserted", createdAtMs: 251 };
    let firstPageReads = 0;
    const listAutomationRunsPage = vi.fn(async (_automationId: string, cursor?: string) => {
      if (!cursor) {
        firstPageReads += 1;
        return {
          representation: "page.v1" as const,
          data: firstPageReads === 1
            ? history.slice(0, 50)
            : [inserted, ...history.slice(0, 49)],
          nextCursor: "runs-page-1",
        };
      }
      const page = Number(cursor.split("-").at(-1));
      return {
        representation: "page.v1" as const,
        data: history.slice(page * 50, page * 50 + 50),
        nextCursor: page < 4 ? `runs-page-${page + 1}` : null,
      };
    });
    const { commands, store } = setup({
      listAutomationRunsPage,
      runAutomation: vi.fn(async () => inserted),
    });
    store.setState((s) => ({ automation: { ...s.automation, definitions: { [definition.id]: definition } } }));

    await commands.loadAutomationRuns(definition.id);
    for (let page = 1; page < 5; page += 1) {
      await commands.loadMoreAutomationRuns(definition.id);
    }
    await commands.runAutomation(definition.id);

    expect(listAutomationRunsPage).toHaveBeenCalledTimes(6);
    expect(store.getState().automation.runsByDefinition[definition.id]).toHaveLength(50);
    expect(store.getState().automation.runsByDefinition[definition.id]?.[0]).toEqual(inserted);
    expect(store.getState().automation.runsHasMoreByDefinition[definition.id]).toBe(true);
  });

  it("merges run updates into selected history without refreshing definitions", async () => {
    const updated = { ...run, state: "running" as const, updatedAtMs: 3 };
    const readAutomationRun = vi.fn(async () => updated);
    const listAutomationRunsPage = vi.fn(async () => ({
      representation: "page.v1" as const,
      data: [run],
      nextCursor: null,
    }));
    const { commands, store } = setup({ readAutomationRun, listAutomationRunsPage });
    store.setState((s) => ({ automation: { ...s.automation, definitions: { [definition.id]: definition } } }));
    await commands.loadAutomationRuns(definition.id);
    const refresh = vi.spyOn(commands, "refreshAutomations");

    commands.acceptAppliedEvents([{
      serviceInstanceId: "service-1",
      sequence: 2,
      revision: 2,
      kind: "automation.run.updated",
      payload: { id: run.id, automationId: definition.id },
    }]);

    await vi.waitFor(() => expect(readAutomationRun).toHaveBeenCalledWith(run.id));
    expect(store.getState().automation.runsByDefinition[definition.id]?.[0]).toEqual(updated);
    expect(listAutomationRunsPage).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not publish an older history failure after a newer success", async () => {
    const older = deferred<{ data: AutomationRun[] }>();
    const { commands, store } = setup({
      listAutomationRuns: vi.fn()
        .mockReturnValueOnce(older.promise)
        .mockResolvedValueOnce({ data: [run] }),
    });
    store.setState((s) => ({ automation: { ...s.automation, definitions: { [definition.id]: definition } } }));

    const stale = commands.loadAutomationRuns(definition.id);
    await commands.loadAutomationRuns(definition.id);
    older.reject(new LocalApiError(503, {
      code: "old_history_failed",
      message: "Old history failed.",
    }));
    await expect(stale).rejects.toMatchObject({ code: "old_history_failed" });

    expect(store.getState().automation.failure).toBeNull();
    expect(store.getState().automation.runsByDefinition[definition.id])
      .toEqual([run]);
  });

  it("ignores history results after authority invalidation", async () => {
    const pending = deferred<{ data: AutomationRun[] }>();
    const { commands, store } = setup({
      listAutomationRuns: vi.fn(() => pending.promise),
    });
    store.setState((s) => ({ automation: { ...s.automation, definitions: { [definition.id]: definition } } }));
    const request = commands.loadAutomationRuns(definition.id);
    const newerFailure = new LocalApiError(503, {
      code: "new_account_failure",
      message: "New account failed.",
    });

    commands.invalidate();
    store.setState((s) => ({
      account: { authenticated: false, access: "signedOut", capabilities: [] },
      automation: { ...s.automation, failure: newerFailure },
      serviceInstanceId: "service-2",
    }));
    pending.resolve({ data: [run] });
    await request;

    expect(store.getState().automation.runsByDefinition[definition.id]).toBeUndefined();
    expect(store.getState().automation.failure).toBe(newerFailure);
  });

  it("preserves a draft while refreshing after a revision conflict", async () => {
    const draft = {
      ...definition.draft,
      prompt: "Keep this local edit",
    } satisfies AutomationDraft;
    const listAutomations = vi.fn(async () => ({ data: [definition] }));
    const updateAutomation = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "automation_revision_conflict",
        message: "Automation changed.",
      });
    });
    const { commands, store } = setup({
      listAutomations,
      updateAutomation,
    });
    commands.setAutomationDraft(definition.id, draft);

    await expect(commands.updateAutomation(definition.id, 1, draft))
      .rejects.toMatchObject({ code: "automation_revision_conflict" });

    expect(store.getState().automation.draftById[definition.id]).toEqual(draft);
    expect(listAutomations).toHaveBeenCalledOnce();
    expect(store.getState().failure).toBeNull();
  });

  it.each(["create", "update", "pause", "run"] as const)(
    "does not commit an old-account %s success after invalidation",
    async (operation) => {
      const pending = deferred<AutomationDefinition | AutomationRun>();
      const acknowledgeAutomationMutationDelivery = vi.fn(async () => {});
      const overrides = {
        acknowledgeAutomationMutationDelivery,
        createAutomation: vi.fn(() => pending.promise),
        updateAutomation: vi.fn(() => pending.promise),
        pauseAutomation: vi.fn(() => pending.promise),
        runAutomation: vi.fn(() => pending.promise),
      } as unknown as Partial<LocalApiClient>;
      const { commands, store } = setup(overrides);
      store.setState((s) => ({
        automation: { ...s.automation, definitions: { [definition.id]: definition }, order: [definition.id] },
      }));
      const request = invokeMutation(commands, operation);

      commands.invalidate();
      store.setState({
        account: { authenticated: false, access: "signedOut", capabilities: [] },
        serviceInstanceId: "service-2",
      });
      pending.resolve(operation === "run"
        ? run
        : { ...definition, revision: 2, paused: operation === "pause" });
      await expect(request).rejects.toMatchObject({
        name: "MutationAuthorityChangedError",
      });

      expect(store.getState().automation.definitions[definition.id]).toBe(definition);
      expect(store.getState().automation.runsByDefinition[definition.id]).toBeUndefined();
      expect(acknowledgeAutomationMutationDelivery).not.toHaveBeenCalled();
    },
  );

  it.each(["create", "update", "pause", "run"] as const)(
    "does not publish an old-account %s failure after invalidation",
    async (operation) => {
      const pending = deferred<AutomationDefinition | AutomationRun>();
      const overrides = {
        createAutomation: vi.fn(() => pending.promise),
        updateAutomation: vi.fn(() => pending.promise),
        pauseAutomation: vi.fn(() => pending.promise),
        runAutomation: vi.fn(() => pending.promise),
      } as unknown as Partial<LocalApiClient>;
      const { commands, store } = setup(overrides);
      const request = invokeMutation(commands, operation);
      const newerFailure = new LocalApiError(503, {
        code: "new_account_failure",
        message: "New account failed.",
      });

      commands.invalidate();
      store.setState((s) => ({
        account: { authenticated: false, access: "signedOut", capabilities: [] },
        automation: { ...s.automation, failure: newerFailure },
        serviceInstanceId: "service-2",
      }));
      pending.reject(new LocalApiError(503, {
        code: "old_account_failure",
        message: "Old account failed.",
      }));
      await expect(request).rejects.toMatchObject({
        name: "MutationAuthorityChangedError",
        cause: { code: "old_account_failure" },
      });

      expect(store.getState().automation.failure).toBe(newerFailure);
    },
  );
});

function invokeMutation(
  commands: AutomationCommands,
  operation: "create" | "update" | "pause" | "run",
): Promise<AutomationDefinition | AutomationRun> {
  switch (operation) {
    case "create":
      return commands.createAutomation(definition.draft);
    case "update":
      return commands.updateAutomation(definition.id, 1, definition.draft);
    case "pause":
      return commands.pauseAutomation(definition.id, 1);
    case "run":
      return commands.runAutomation(definition.id);
  }
}

function setup(overrides: Partial<LocalApiClient>) {
  const store = createWorkbenchStore();
  store.setState({
    account: {
      authenticated: true,
      access: "active",
      capabilities: [],
    },
    serviceInstanceId: "service-1",
  });
  const listAutomations = overrides.listAutomations
    ?? vi.fn(async () => ({ data: [definition] }));
  const listAutomationRuns = overrides.listAutomationRuns
    ?? vi.fn(async () => ({ data: [run] }));
  const client = {
    acknowledgeAutomationMutationDelivery: vi.fn(async () => {}),
    acknowledgeAutomationMutationRecovery: vi.fn(async () => {}),
    listAutomationPage: vi.fn(async () => ({
      representation: "page.v1" as const,
      ...(await listAutomations()),
      nextCursor: null,
    })),
    listAutomationMutationRecoveries: vi.fn(async () => ({ data: [] })),
    listAutomationRunsPage: vi.fn(async (automationId: string) => ({
      representation: "page.v1" as const,
      ...(await listAutomationRuns(automationId)),
      nextCursor: null,
    })),
    readAutomation: vi.fn(async () => definition),
    ...overrides,
  } as LocalApiClient;
  const requestIds = new Map<string, number>();
  const requestId = (prefix: string) => {
    const ordinal = (requestIds.get(prefix) ?? 0) + 1;
    requestIds.set(prefix, ordinal);
    return `${prefix}-request-${ordinal}`;
  };
  const commands = new AutomationCommands({
    client,
    mutations: new MutationCoordinator(store, requestId),
    requestId,
    store,
  });
  return { commands, store };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, reject, resolve };
}

function automationEvent(sequence: number) {
  return {
    serviceInstanceId: "service-1",
    sequence,
    revision: sequence,
    kind: "automation.updated" as const,
    payload: {},
  };
}
