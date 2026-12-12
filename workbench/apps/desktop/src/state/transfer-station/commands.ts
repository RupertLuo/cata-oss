import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import type { AccountSnapshot, EventEnvelope } from "../../local-backend/contracts";
import type {
  DraftInsert,
  TransferSourceRef,
  TransferStationClient,
  TransferStationSnapshot,
} from "../../local-backend/transfer-station";
import { createRequestId } from "../../local-backend/request-id";
import type { WorkbenchStore } from "../workbench-store";
import { initialTransferStationState } from "./state";

type RequestIdFactory = (prefix: string) => string;
type FailureLane = "load" | "add" | "clear" | "remove" | "retry" | "resolve";

interface ControllerEpoch {
  lifecycle: object;
  account: string;
  serviceInstanceId: string | null;
}

export class TransferStationCommands {
  readonly #owners = new Map<string, object>();
  #lifecycleEpoch: object = {};
  #snapshotRevision = 0;

  constructor(
    private readonly client: TransferStationClient,
    private readonly store: WorkbenchStore,
    private readonly requestId: RequestIdFactory = createRequestId,
  ) {}

  invalidate(): void {
    this.#lifecycleEpoch = {};
    this.#snapshotRevision += 1;
    this.#owners.clear();
    if (this.store.getState().transferStation.loadStatus === "loading") {
      this.store.setState((state) => ({
        transferStation: { ...state.transferStation, loadStatus: "idle" },
      }));
    }
  }

  hardReset(): void {
    this.#lifecycleEpoch = {};
    this.#snapshotRevision += 1;
    this.#owners.clear();
    this.store.setState({ transferStation: initialTransferStationState() });
  }

  acceptAppliedEvents(events: readonly EventEnvelope[]): void {
    if (!events.some((event) => event.kind === "transferStation.updated")) return;
    this.#snapshotRevision += 1;
    this.#owners.clear();
  }

  async load(): Promise<void> {
    const lane = "load";
    const owner = this.#begin(lane);
    const epoch = this.#epoch();
    const snapshotRevision = this.#beginSnapshot();
    this.store.setState((state) => ({
      transferStation: {
        ...state.transferStation,
        loadStatus: "loading",
      },
    }));
    try {
      const snapshot = await this.client.list();
      if (this.#isCurrent(lane, owner, epoch)) {
        if (this.#snapshotIsCurrent(snapshotRevision)) {
          this.commitSnapshot(snapshot);
        } else {
          this.store.setState((state) => ({
            transferStation: {
              ...state.transferStation,
              loadStatus: state.transferStation.loadStatus === "loading"
                ? "idle"
                : state.transferStation.loadStatus,
            },
          }));
        }
        this.store.setState((state) => ({
          transferStation: { ...state.transferStation, loadFailure: null },
        }));
      }
    } catch (error) {
      if (this.#isCurrent(lane, owner, epoch)) {
        this.store.setState((state) => ({
          transferStation: {
            ...state.transferStation,
            loadStatus: "error",
            loadFailure: transferFailure(error, "load"),
          },
        }));
      }
      throw error;
    } finally {
      this.#release(lane, owner);
    }
  }

  async saveLibrary(source: TransferSourceRef, favorite: boolean, title?: string): Promise<void> {
    await this.#snapshotMutation("add", undefined, () => {
      if (!this.client.saveLibrary) throw new Error("library_unavailable");
      return this.client.saveLibrary(source, favorite, this.requestId("library-save"), title);
    });
  }

  async changeLibrary(itemIds: string[], action: "favorite" | "unfavorite" | "removeReadlist", confirmDelete = false): Promise<void> {
    await this.#snapshotMutation("remove", itemIds[0], () => {
      if (!this.client.changeLibrary) throw new Error("library_unavailable");
      return this.client.changeLibrary(itemIds, action, confirmDelete, this.requestId("library-change"));
    });
  }

  async add(source: TransferSourceRef): Promise<void> {
    await this.#snapshotMutation("add", undefined, () => (
      this.client.add(source, this.requestId("transfer-station-add"))
    ));
  }

  async remove(itemId: string): Promise<void> {
    await this.#snapshotMutation("remove", itemId, () => (
      this.client.remove(itemId, this.requestId("transfer-station-remove"))
    ));
  }

  async clear(): Promise<void> {
    await this.#snapshotMutation("clear", undefined, () => (
      this.client.clear(this.requestId("transfer-station-clear"))
    ));
  }

  async retry(itemId: string): Promise<void> {
    await this.#snapshotMutation("retry", itemId, () => (
      this.client.retry(itemId, this.requestId("transfer-station-retry"))
    ));
  }

  async resolve(itemId: string): Promise<DraftInsert> {
    const lane = laneKey("resolve", itemId);
    const owner = this.#begin(lane);
    const epoch = this.#epoch();
    try {
      const insert = await this.client.resolve(
        itemId,
        this.requestId("transfer-station-resolve"),
      );
      if (this.#isCurrent(lane, owner, epoch)) {
        this.#setFailure("resolve", itemId, null);
      }
      return insert;
    } catch (error) {
      if (this.#isCurrent(lane, owner, epoch)) {
        this.#setFailure("resolve", itemId, transferFailure(error, "resolve"));
      }
      throw error;
    } finally {
      this.#release(lane, owner);
    }
  }

  dismissFailure(lane: FailureLane, itemId?: string): void {
    this.#setFailure(lane, itemId, null);
  }

  async #snapshotMutation(
    failureLane: Exclude<FailureLane, "load" | "resolve">,
    itemId: string | undefined,
    execute: () => Promise<TransferStationSnapshot>,
  ): Promise<void> {
    const lane = laneKey(failureLane, itemId);
    const owner = this.#begin(lane);
    const epoch = this.#epoch();
    const snapshotRevision = this.#beginSnapshot();
    try {
      const snapshot = await execute();
      if (this.#isCurrent(lane, owner, epoch)) {
        if (this.#snapshotIsCurrent(snapshotRevision)) this.commitSnapshot(snapshot);
        this.#setFailure(failureLane, itemId, null);
      }
    } catch (error) {
      if (this.#isCurrent(lane, owner, epoch)) {
        this.#setFailure(failureLane, itemId, transferFailure(error, failureLane));
      }
      throw error;
    } finally {
      this.#release(lane, owner);
    }
  }

  #begin(ownerLane: string): object {
    const owner = {};
    this.#owners.set(ownerLane, owner);
    return owner;
  }

  #beginSnapshot(): number {
    this.#snapshotRevision += 1;
    return this.#snapshotRevision;
  }

  #snapshotIsCurrent(revision: number): boolean {
    return revision === this.#snapshotRevision;
  }

  #release(lane: string, owner: object): void {
    if (this.#owners.get(lane) === owner) this.#owners.delete(lane);
  }

  #epoch(): ControllerEpoch {
    const state = this.store.getState();
    return {
      lifecycle: this.#lifecycleEpoch,
      account: accountIdentity(state.account),
      serviceInstanceId: state.serviceInstanceId,
    };
  }

  #isCurrent(lane: string, owner: object, epoch: ControllerEpoch): boolean {
    const state = this.store.getState();
    return this.#owners.get(lane) === owner
      && epoch.lifecycle === this.#lifecycleEpoch
      && epoch.account === accountIdentity(state.account)
      && epoch.serviceInstanceId === state.serviceInstanceId;
  }

  #setFailure(lane: FailureLane, itemId: string | undefined, failure: AppFailure | null): void {
    this.store.setState((state) => {
      const transferStation = state.transferStation;
      if (lane === "load") return {
        transferStation: { ...transferStation, loadFailure: failure },
      };
      if (lane === "add") return {
        transferStation: { ...transferStation, addFailure: failure },
      };
      if (lane === "clear") return {
        transferStation: { ...transferStation, clearFailure: failure },
      };
      if (!itemId) return {};
      const key = lane === "remove"
        ? "removeFailures"
        : lane === "retry"
          ? "retryFailures"
          : "resolveFailures";
      return {
        transferStation: {
          ...transferStation,
          [key]: failure === null
            ? omitKey(transferStation[key], itemId)
            : { ...transferStation[key], [itemId]: failure },
        },
      };
    });
  }

  private commitSnapshot(snapshot: TransferStationSnapshot): void {
    this.store.setState((state) => ({
      transferStation: {
        ...state.transferStation,
        items: snapshot.items,
        loadStatus: "ready",
      },
    }));
  }
}

function transferFailure(error: unknown, lane: FailureLane): AppFailure {
  return toAppFailure(error, {
    status: null,
    code: `transfer_station_${lane}_failed`,
    message: "The Transfer Station operation could not be completed.",
    action: `Retry the Transfer Station ${lane} operation.`,
    retryable: null,
    diagnostic: null,
  });
}

function laneKey(lane: FailureLane, itemId?: string): string {
  return itemId ? `${lane}:${itemId}` : lane;
}

function accountIdentity(account: AccountSnapshot): string {
  return `${account.accountEpoch ?? 0}:${account.authenticated}:${account.access}:${account.accountId ?? account.user?.id ?? ""}`;
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}
