import { describe, expect, it } from "vitest";

import { LocalApiError } from "./local-api-error";

describe("LocalApiError", () => {
  it("preserves stable network and contract errors", () => {
    expect(LocalApiError.network()).toMatchObject({
      name: "LocalApiError",
      status: 0,
      code: "network_unavailable",
      message: "Cata Local Backend is unavailable.",
      action: "Wait for the desktop service to reconnect, then retry.",
      retryable: true,
      diagnostic: null,
    });
    expect(LocalApiError.contract()).toMatchObject({
      name: "LocalApiError",
      status: 502,
      code: "response_contract_invalid",
      message: "Cata Local Backend returned an unsupported response.",
      action: "Restart Cata with the pinned runtime.",
      retryable: false,
      diagnostic: null,
    });
  });
});
