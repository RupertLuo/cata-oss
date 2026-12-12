import { describe, expect, it, vi } from "vitest";

import type { TransferStationClient } from "../../local-backend/transfer-station";
import { LocalApiError } from "../../local-backend/local-api-error";
import type { EventEnvelope } from "../../local-backend/contracts";
import { initialTransferStationState } from "./state";
import { createWorkbenchStore } from "../workbench-store";
import { TransferStationCommands } from "./commands";

describe("TransferStationCommands", () => {
  it("retains diagnostic-bearing load and item mutation failures independently", async () => {
    const loadFailure = diagnosticFailure("transfer_list_unavailable");
    const removeFailure = diagnosticFailure("transfer_remove_unavailable");
    const client = {
      list: vi.fn().mockRejectedValue(loadFailure),
      remove: vi.fn().mockRejectedValue(removeFailure),
    } as unknown as TransferStationClient;
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands(client, store, () => "request-1");

    await expect(commands.load()).rejects.toBe(loadFailure);
    expect(store.getState().transferStation.loadFailure).toMatchObject({
      code: "transfer_list_unavailable",
      diagnostic: { rawCode: "raw_transfer_list_unavailable" },
    });

    await expect(commands.remove("item-1")).rejects.toBe(removeFailure);
    expect(store.getState().transferStation.removeFailures["item-1"])
      .toMatchObject({
        code: "transfer_remove_unavailable",
        diagnostic: { rawCode: "raw_transfer_remove_unavailable" },
      });
    expect(store.getState().transferStation.loadFailure?.code)
      .toBe("transfer_list_unavailable");
  });

  it("drops stale mutation commits after authority invalidation", async () => {
    const pending = deferred<{ items: [] }>();
    const client = {
      add: vi.fn(() => pending.promise),
    } as unknown as TransferStationClient;
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands(client, store, () => "request-1");

    const operation = commands.add({ kind: "brokerReport", reportId: "report-1" });
    commands.invalidate();
    pending.resolve({ items: [] });
    await operation;

    expect(store.getState().transferStation.loadStatus).toBe("idle");
  });

  it("clears account-owned data only on a hard authority reset", () => {
    const store = createWorkbenchStore();
    store.setState((state) => ({
      transferStation: {
        ...state.transferStation,
        items: [{
          id: "account-a-item",
          sourceKind: "file",
          title: "private.pdf",
          status: "ready",
          error: null,
          createdAt: 1,
          updatedAt: 1,
        }],
        loadStatus: "loading",
        loadFailure: diagnosticFailure("account_a_failure") as never,
      },
    }));
    const commands = new TransferStationCommands({} as TransferStationClient, store);

    commands.invalidate();
    expect(store.getState().transferStation.items).toHaveLength(1);
    expect(store.getState().transferStation.loadFailure?.code).toBe("account_a_failure");
    expect(store.getState().transferStation.loadStatus).toBe("idle");

    commands.hardReset();
    expect(store.getState().transferStation).toEqual(initialTransferStationState());
  });

  it("keeps a matching failure visible while retrying and clears it only on success", async () => {
    const retryFailure = diagnosticFailure("transfer_retry_failed_once");
    const retry = vi.fn()
      .mockRejectedValueOnce(retryFailure)
      .mockResolvedValueOnce({ items: [] });
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands(
      { retry } as unknown as TransferStationClient,
      store,
    );

    await expect(commands.retry("item-1")).rejects.toBe(retryFailure);
    const pending = deferred<{ items: [] }>();
    retry.mockReturnValueOnce(pending.promise);
    const operation = commands.retry("item-1");
    expect(store.getState().transferStation.retryFailures["item-1"]?.code)
      .toBe("transfer_retry_failed_once");
    pending.resolve({ items: [] });
    await operation;
    expect(store.getState().transferStation.retryFailures["item-1"]).toBeUndefined();
  });

  it("uses one monotonic snapshot authority across mutation lanes", async () => {
    const olderAdd = deferred<{ items: [] }>();
    const newerClear = deferred<{ items: [] }>();
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands({
      add: vi.fn(() => olderAdd.promise),
      clear: vi.fn(() => newerClear.promise),
    } as unknown as TransferStationClient, store);

    const add = commands.add({ kind: "brokerReport", reportId: "report-1" });
    const clear = commands.clear();
    newerClear.resolve({ items: [] });
    await clear;
    olderAdd.resolve({ items: [{
      id: "stale-item",
      sourceKind: "brokerReport",
      title: "stale",
      status: "ready",
      error: null,
      createdAt: 1,
      updatedAt: 1,
    }] } as never);
    await add;

    expect(store.getState().transferStation.items).toEqual([]);
  });

  it("retires pending HTTP snapshots when an event snapshot is accepted", async () => {
    const pending = deferred<{ items: [] }>();
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands({
      list: vi.fn(() => pending.promise),
    } as unknown as TransferStationClient, store);
    const load = commands.load();

    commands.acceptAppliedEvents([{
      kind: "transferStation.updated",
    } as EventEnvelope]);
    pending.resolve({ items: [] });
    await load;

    expect(store.getState().transferStation.loadStatus).toBe("loading");
  });

  it("settles a stale successful load when the newer snapshot mutation fails", async () => {
    const pendingLoad = deferred<{ items: [] }>();
    const pendingAdd = deferred<{ items: [] }>();
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands({
      list: vi.fn(() => pendingLoad.promise),
      add: vi.fn(() => pendingAdd.promise),
    } as unknown as TransferStationClient, store);

    const load = commands.load();
    const add = commands.add({ kind: "brokerReport", reportId: "report-1" });
    pendingLoad.resolve({ items: [] });
    await load;
    pendingAdd.reject(diagnosticFailure("transfer_add_failed"));
    await expect(add).rejects.toMatchObject({ code: "transfer_add_failed" });

    expect(store.getState().transferStation.loadStatus).toBe("idle");
    expect(store.getState().transferStation.addFailure?.code)
      .toBe("transfer_add_failed");
  });

  it("commits authoritative snapshots while resolve keeps membership", async () => {
    const snapshot = {
      items: [{
        id: "item-1",
        sourceKind: "file" as const,
        title: "report.pdf",
        status: "ready" as const,
        error: null,
        createdAt: 1,
        updatedAt: 1,
      }],
    };
    const client = {
      list: vi.fn().mockResolvedValue(snapshot),
      add: vi.fn().mockResolvedValue(snapshot),
      remove: vi.fn().mockResolvedValue({ items: [] }),
      clear: vi.fn().mockResolvedValue({ items: [] }),
      retry: vi.fn().mockResolvedValue(snapshot),
      resolve: vi.fn().mockResolvedValue({ kind: "attachment", path: "/tmp/report.pdf" }),
    } satisfies TransferStationClient;
    const store = createWorkbenchStore();
    const commands = new TransferStationCommands(client, store, () => "request-1");

    await commands.load();
    expect(store.getState().transferStation.items).toEqual(snapshot.items);
    await expect(commands.resolve("item-1")).resolves.toEqual({
      kind: "attachment",
      path: "/tmp/report.pdf",
    });
    expect(store.getState().transferStation.items).toEqual(snapshot.items);
    await commands.remove("item-1");
    expect(store.getState().transferStation.items).toEqual([]);
  });
});

function diagnosticFailure(code: string): LocalApiError {
  return new LocalApiError(503, {
    code,
    message: `${code} message`,
    action: `Retry ${code}.`,
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${code} raw detail`,
      rawAction: null,
    },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });
  return { promise, reject, resolve };
}
