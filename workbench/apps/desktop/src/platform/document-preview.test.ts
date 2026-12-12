import { afterEach, describe, expect, it, vi } from "vitest";

import {
  readFileBytes,
} from "./document-preview";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("document preview bridge", () => {
  it("forwards file reads to the native byte boundary", async () => {
    const desktop = {
      readFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "deck.pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        base64: "AA==",
      })),
    };
    vi.stubGlobal("catalystDesktop", desktop);

    await expect(readFileBytes("/workspace/deck.pptx"))
      .resolves.toMatchObject({ status: "ok", name: "deck.pptx" });

    expect(desktop.readFileBytes).toHaveBeenCalledWith("/workspace/deck.pptx");
  });
});
