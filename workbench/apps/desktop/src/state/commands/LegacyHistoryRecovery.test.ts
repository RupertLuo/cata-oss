import { describe, expect, it, vi } from "vitest";

import type { EventEnvelope } from "../../local-backend/contracts";
import { createWorkbenchStore } from "../workbench-store";
import { LegacyHistoryRecovery } from "./LegacyHistoryRecovery";

function claim(sequence = 1): EventEnvelope {
  return {
    serviceInstanceId: "service-1",
    sequence,
    revision: sequence,
    kind: "legacyHistory.claimed",
    payload: { schemaVersion: 1, resourceCount: 3 },
  };
}

function setup() {
  const store = createWorkbenchStore();
  store.setState({
    account: {
      authenticated: true,
      access: "active",
      accountId: "account-a",
      accountEpoch: 1,
      authoritySource: "live",
      capabilities: [],
    },
    rootState: "ready",
    serviceInstanceId: "service-1",
  });
  return { recovery: new LegacyHistoryRecovery(store), store };
}

describe("LegacyHistoryRecovery", () => {
  it("publishes one validated claim after one successful recovery hydrate", async () => {
    const { recovery, store } = setup();
    const hydrate = vi.fn(async () => undefined);

    expect(recovery.acceptClaim(claim())).toBe(true);
    expect(recovery.acceptClaim(claim(2))).toBe(false);
    await recovery.hydrate(hydrate);
    recovery.complete(true);

    expect(hydrate).toHaveBeenCalledOnce();
    expect(store.getState().legacyHistoryNotice).toBe(true);
  });

  it("keeps duplicate, stale, malformed, and failed recovery claims hidden", async () => {
    const { recovery, store } = setup();
    store.setState({ lastSequence: 1 });

    expect(recovery.acceptClaim(claim())).toBe(false);
    expect(recovery.acceptClaim({
      ...claim(2),
      payload: { schemaVersion: 1, resourceCount: 0 },
    })).toBe(false);
    expect(recovery.acceptClaim(claim(2))).toBe(true);
    await expect(recovery.hydrate(async () => {
      throw new Error("hydrate failed");
    })).rejects.toThrow("hydrate failed");
    recovery.complete(false);

    expect(store.getState().legacyHistoryNotice).toBe(false);
  });

  it("clears an old claim when failed hydration has replaced its authority", async () => {
    const { recovery, store } = setup();
    expect(recovery.acceptClaim(claim())).toBe(true);

    await expect(recovery.hydrate(async () => {
      store.setState({
        account: {
          ...store.getState().account,
          accountId: "account-b",
          accountEpoch: 2,
        },
      });
      throw new Error("new authority hydration failed");
    })).rejects.toThrow("new authority hydration failed");

    expect(recovery.acceptClaim(claim(2))).toBe(true);
  });

  it("preserves a visible notice across same-authority hydrates", async () => {
    const { recovery, store } = setup();
    expect(recovery.acceptClaim(claim())).toBe(true);
    await recovery.hydrate(async () => undefined);
    recovery.complete(true);

    await recovery.hydrate(async () => undefined);

    expect(store.getState().legacyHistoryNotice).toBe(true);
  });

  it("clears on authority replacement and explicit dismissal", async () => {
    const { recovery, store } = setup();
    expect(recovery.acceptClaim(claim())).toBe(true);
    await recovery.hydrate(async () => undefined);
    recovery.complete(true);

    await recovery.hydrate(async () => {
      store.setState({ serviceInstanceId: "service-2" });
    });
    expect(store.getState().legacyHistoryNotice).toBe(false);

    store.setState({ serviceInstanceId: "service-1" });
    expect(recovery.acceptClaim(claim(2))).toBe(true);
    await recovery.hydrate(async () => undefined);
    recovery.complete(true);
    recovery.dismiss();
    expect(store.getState().legacyHistoryNotice).toBe(false);
  });
});
