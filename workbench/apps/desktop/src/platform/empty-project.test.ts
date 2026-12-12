import { afterEach, describe, expect, it, vi } from "vitest";

import { createEmptyProject } from "./empty-project";

afterEach(() => vi.unstubAllGlobals());

describe("empty project platform adapter", () => {
  it("throws the exact sanitized native diagnostic for a resolved failure", async () => {
    vi.stubGlobal("catalystDesktop", {
      createEmptyProject: vi.fn(async () => ({
        status: "failed" as const,
        code: "filesystem_denied",
        message: "The project directory could not be created because access was denied.",
        diagnostic: {
          source: "native" as const,
          rawCode: "EACCES",
          rawMessage: "Downloads ACL denied mkdir",
        },
      })),
    });

    await expect(createEmptyProject("Alpha")).rejects.toMatchObject({
      code: "filesystem_denied",
      diagnostic: { rawCode: "EACCES", rawMessage: "Downloads ACL denied mkdir" },
    });
  });
});
