// Boundary: typed PPT Pro Local API client tests.

import { describe, expect, it, vi } from "vitest";

import { createPptProClient } from "./client";

describe("PPT Pro client", () => {
  it("loads a bounded template preview from its dedicated endpoint", async () => {
    const preview = new Blob(["<svg></svg>"], { type: "image/svg+xml" });
    const requestBlob = vi.fn(async () => preview);
    const client = createPptProClient({
      request: vi.fn(),
      mutation: vi.fn(),
      requestBlob,
      segment: encodeURIComponent,
      contractError: () => new Error("contract"),
    });

    await expect(client.readPptProTemplatePreview("personal-a")).resolves.toBe(preview);
    expect(requestBlob).toHaveBeenCalledWith(
      "/v1/ppt-pro/templates/personal-a/preview",
      2 * 1024 * 1024,
      ["image/svg+xml"],
    );
  });
});
