import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { ResearchRepositoryCommands } from "../../state/research-repository/commands";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useResearchRepositoryBinding } from "./binding";

describe("useResearchRepositoryBinding", () => {
  it("subscribes only to the research repository slice", () => {
    const store = createWorkbenchStore();
    const commands = {
      brokerReports: {},
    } as unknown as ResearchRepositoryCommands;
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useResearchRepositoryBinding(store, commands);
    });

    act(() => store.setState((s) => ({ automation: { ...s.automation, refreshing: true } })));
    expect(renderCount).toBe(1);

    act(() => store.setState((state) => ({
      researchRepository: {
        brokerReports: {
          ...state.researchRepository.brokerReports,
          query: "semiconductors",
        },
      },
    })));
    expect(renderCount).toBe(2);
    expect(result.current.brokerReports.state.query).toBe("semiconductors");

    const previousAuthority = result.current.authorityKey;
    act(() => store.setState((state) => ({
      researchRepository: {
        brokerReports: {
          ...state.researchRepository.brokerReports,
          loadVersion: state.researchRepository.brokerReports.loadVersion + 1,
        },
      },
    })));
    expect(result.current.authorityKey).not.toBe(previousAuthority);
  });
});
