import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { SelectedChannelCommands } from "../../state/selected-channel/commands";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useSelectedChannelBinding } from "../../state/selected-channel/binding";

describe("useSelectedChannelBinding", () => {
  it("subscribes only to the selected-channel slice", () => {
    const store = createWorkbenchStore();
    const commands = {
      followedCompanies: {},
      home: {},
      rss: {},
      wechat: {},
    } as unknown as SelectedChannelCommands;
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useSelectedChannelBinding(store, commands);
    });

    act(() => store.setState((s) => ({ automation: { ...s.automation, refreshing: true } })));
    expect(renderCount).toBe(1);

    act(() => store.setState((state) => ({
      selectedChannel: {
        ...state.selectedChannel,
        home: {
          ...state.selectedChannel.home,
          status: "ready",
        },
      },
    })));
    expect(renderCount).toBe(2);
    expect(result.current.home.state.status).toBe("ready");
  });

  it("projects every selected-channel authority component into the key", () => {
    const store = createWorkbenchStore();
    const commands = {
      followedCompanies: {},
      home: {},
      rss: {},
      wechat: {},
    } as unknown as SelectedChannelCommands;
    const { result } = renderHook(() => useSelectedChannelBinding(store, commands));

    expect(result.current.authorityKey).toBe(":0:signedOut:");

    act(() => store.setState({
      serviceInstanceId: "service-2",
      account: {
        ...store.getState().account,
        accountEpoch: 3,
        access: "active",
        accountId: "account-2",
      },
    }));

    expect(result.current.authorityKey).toBe("service-2:3:active:account-2");
  });
});
