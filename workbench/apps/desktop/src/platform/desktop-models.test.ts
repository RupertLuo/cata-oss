import { describe, expect, it } from "vitest";

import { decodeDesktopModelPreparationState } from "./desktop-models";

describe("desktop model preparation state", () => {
  it("accepts bounded byte progress", () => {
    expect(
      decodeDesktopModelPreparationState({
        state: "downloading",
        completedBytes: 125,
        totalBytes: 500,
      }),
    ).toEqual({ state: "downloading", completedBytes: 125, totalBytes: 500 });
  });

  it("fails closed for malformed progress", () => {
    expect(
      decodeDesktopModelPreparationState({
        state: "downloading",
        completedBytes: 501,
        totalBytes: 500,
      }),
    ).toEqual({ state: "failed", retryable: true });
  });
});
