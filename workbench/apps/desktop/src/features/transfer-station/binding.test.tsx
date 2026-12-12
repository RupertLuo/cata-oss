import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { TransferStationCommands } from "../../state/transfer-station/commands";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useTransferStationBinding } from "./binding";

describe("useTransferStationBinding", () => {
  it("reloads for a new account on the same service instance", async () => {
    const store = createWorkbenchStore();
    const load = vi.fn(async () => undefined);
    const commands = { load } as unknown as TransferStationCommands;
    store.setState({
      account: activeAccount("user-a"),
      serviceInstanceId: "service-1",
    });
    renderHook(() => useTransferStationBinding(store, commands));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));

    act(() => store.setState({ account: activeAccount("user-b") }));

    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });
});

function activeAccount(id: string) {
  return {
    authenticated: true,
    access: "active" as const,
    capabilities: [],
    user: { id, email: `${id}@example.com`, name: id, role: "user" },
  };
}
