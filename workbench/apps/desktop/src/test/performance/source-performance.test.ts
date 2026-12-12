import { afterAll, describe, expect, it } from "vitest";

import { computeVariableListWindow } from "../../ui/variable-list-virtualizer";
import type { ThreadResource } from "../../local-backend/contracts";
import { emitPerformanceProcessMetrics } from "./process-metrics";

const profile = process.env.CATALYST_PERFORMANCE_PROFILE === "stress" ? "stress" : "smoke";
const scenario = process.env.CATALYST_PERFORMANCE_SCENARIO;
const seed = Number(process.env.CATALYST_PERFORMANCE_SEED ?? 0x5eed1234) >>> 0;

afterAll(() => emitPerformanceProcessMetrics("renderer-source-test"));

function fixedValues(count: number): number[] {
  let state = seed;
  return Array.from({ length: count }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  });
}

describe("source performance working sets", () => {
  it.runIf(scenario === "large-history")("bounds a fixed-seed large conversation history window", () => {
    const count = profile === "stress" ? 100_000 : 10_000;
    const values = fixedValues(count);
    const history: ThreadResource = {
      id: "synthetic-history", name: "Synthetic history", preview: "synthetic",
      ephemeral: false, modelProvider: "synthetic", cwd: "/synthetic",
      turns: values.map((value, index) => ({
        id: `synthetic-turn-${index}`,
        state: "completed",
        items: [{
          id: `synthetic-item-${index}`,
          kind: "agentMessage",
          state: "completed",
          text: `synthetic-${value}`,
        }],
      } satisfies ThreadResource["turns"][number])),
    };
    const heights = values.map((value) => 120 + value % 481);
    expect(history.turns).toHaveLength(count);
    expect(history.turns[0].items[0].id).toBe("synthetic-item-0");
    expect(history.turns.at(-1)?.id).toBe(`synthetic-turn-${count - 1}`);
    const expectedTotal = heights.reduce((sum, height) => sum + height, 0);
    for (const value of fixedValues(profile === "stress" ? 500 : 200)) {
      const viewportHeight = 900;
      const window = computeVariableListWindow({
        heights,
        overscan: 2,
        scrollTop: value % Math.max(1, expectedTotal - viewportHeight),
        viewportHeight,
      });
      expect(window.total).toBe(expectedTotal);
      expect(window.start).toBeLessThanOrEqual(window.visibleStart);
      expect(window.visibleEnd).toBeLessThanOrEqual(window.end);
      expect(window.end - window.start).toBeLessThanOrEqual(14);
      expect(window.top + window.bottom).toBeLessThanOrEqual(window.total);
    }
    history.turns.length = 0;
    heights.length = 0;
    values.length = 0;
    expect(history.turns).toHaveLength(0);
    expect(heights).toHaveLength(0);
  });

});
