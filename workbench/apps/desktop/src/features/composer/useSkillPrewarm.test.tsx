import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { recordBestEffortFailure } from "../../platform/error-diagnostics";
import { useSkillPrewarm } from "./useSkillPrewarm";

vi.mock("../../platform/error-diagnostics", () => ({
  recordBestEffortFailure: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function pendingPreparation() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const firstSkill = [{ id: "first", version: "1.0.0" }];
const secondSkill = [{ id: "second", version: "1.0.0" }];

describe("useSkillPrewarm", () => {
  it("keeps the latest selection ready when an earlier preparation fails", async () => {
    const first = pendingPreparation();
    const second = pendingPreparation();
    const prepare = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useSkillPrewarm(prepare));

    act(() => result.current.prewarmSkills(firstSkill));
    act(() => result.current.prewarmSkills(secondSkill));
    expect(result.current.prewarm).toBe("preparing");
    await act(async () => second.resolve());
    expect(result.current.prewarm).toBe("ready");

    const failure = new Error("Earlier preparation failed");
    await act(async () => first.reject(failure));
    expect(result.current.prewarm).toBe("ready");
    expect(recordBestEffortFailure).toHaveBeenCalledWith(
      "composer.skill.prewarm",
      failure,
    );
    expect(prepare.mock.calls).toEqual([[firstSkill], [secondSkill]]);
  });

  it("clearing the selection invalidates a pending preparation without calling the backend", async () => {
    const pending = pendingPreparation();
    const prepare = vi.fn(() => pending.promise);
    const { result } = renderHook(() => useSkillPrewarm(prepare));

    act(() => result.current.prewarmSkills(firstSkill));
    act(() => result.current.prewarmSkills([]));
    expect(result.current.prewarm).toBe("idle");
    await act(async () => pending.resolve());
    expect(result.current.prewarm).toBe("idle");
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
