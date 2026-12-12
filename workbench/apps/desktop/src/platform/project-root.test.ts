import { afterEach, describe, expect, it, vi } from "vitest";

import { inspectProjectRoot } from "./project-root";

afterEach(() => vi.unstubAllGlobals());

describe("inspectProjectRoot", () => {
  it("retains the normalized native failure without exposing its project path", async () => {
    vi.stubGlobal("catalystDesktop", {
      inspectProjectRoot: vi.fn(async () => ({
        status: "unavailable" as const,
        code: "project_root_denied",
        message: "Access to the project root was denied.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "EACCES",
          rawMessage: "lstat D:/work/alpha failed with EACCES",
          rawAction: "Grant folder access.",
        },
      })),
    });

    await expect(inspectProjectRoot("D:/work/alpha")).resolves.toEqual({
      status: "unavailable",
      failure: {
        status: null,
        code: "project_root_denied",
        message: "Access to the project root was denied.",
        action: "重新定位项目文件夹，或恢复该目录的访问权限。",
        retryable: true,
        diagnostic: {
          source: "electron",
          rawCode: "EACCES",
          rawMessage: "lstat [PATH]",
          rawAction: "Grant folder access.",
        },
      },
    });
  });
});
