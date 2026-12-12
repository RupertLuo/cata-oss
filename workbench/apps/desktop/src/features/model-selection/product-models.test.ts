// Boundary: Runtime-backed product model presentation tests only.

import { describe, expect, it } from "vitest";

import type { ReasoningEffort } from "../../local-backend/contracts";
import type { ReadyModelSelection } from "../../state/workbench-store";
import {
  productModelPresentation,
  reasoningEffortLabel,
  reasoningEffortsForModel,
  resolveReasoningEffortForModel,
} from "./product-models";

describe("Runtime-backed model metadata", () => {
  it("uses Runtime names without a Renderer model catalog", () => {
    expect(productModelPresentation(model("provider/new-model"))).toEqual({
      name: "New Model",
      description: "Provider",
    });
    expect(productModelPresentation(null)).toBeNull();
  });

  it("uses the advertised reasoning efforts and default", () => {
    const selection = model("provider/new-model", ["medium", "high"], "medium");
    expect(reasoningEffortsForModel(selection)).toEqual(["medium", "high"]);
    expect(resolveReasoningEffortForModel(selection, "xhigh")).toBe("medium");
    expect(resolveReasoningEffortForModel(selection, "high")).toBe("high");
  });

  it("keeps a safe fallback for legacy metadata", () => {
    expect(reasoningEffortsForModel(model("provider/legacy"))).toEqual([
      "high",
    ]);
    expect(reasoningEffortLabel("max")).toBe("最高");
  });
});

function model(
  modelId: string,
  supportedReasoningEfforts?: ReasoningEffort[],
  defaultReasoningEffort?: ReasoningEffort,
): ReadyModelSelection {
  return {
    modelId,
    modelProvider: "catalyst",
    displayName: "New Model",
    providerId: "provider",
    providerDisplayName: "Provider",
    supportedReasoningEfforts,
    defaultReasoningEffort,
  };
}
