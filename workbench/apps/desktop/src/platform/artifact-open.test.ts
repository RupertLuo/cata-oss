import { afterEach, describe, expect, it, vi } from "vitest";

import {
  copyArtifactContent,
  copyArtifactPath,
  openArtifact,
  openArtifactPath,
  openArtifactWith,
  revealArtifact,
} from "./artifact-open";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("openArtifact", () => {
  it("delegates only the Runtime materialized path to the native opener", async () => {
    const open = vi.fn(async () => ({ status: "opened" as const, path: "/tmp/report.docx" }));

    await expect(openArtifact(
      { materializedPath: "/app-data/artifacts/thread-1/turn-1/artifact-1/report.docx" },
      open,
    )).resolves.toEqual({ status: "opened", path: "/tmp/report.docx" });
    expect(open).toHaveBeenCalledWith(
      "/app-data/artifacts/thread-1/turn-1/artifact-1/report.docx",
    );
  });

  it("keeps generic file actions behind the same artifact boundary", async () => {
    const desktop = {
      copyFileContent: vi.fn(async () => ({ status: "copied" as const, mode: "text" as const })),
      copyFilePath: vi.fn(async () => ({ status: "copied" as const })),
      openArtifact: vi.fn(async (path: string) => ({ status: "opened" as const, path })),
      openFileWith: vi.fn(async () => ({ status: "shown" as const })),
      revealTurnAttachment: vi.fn(async () => ({ status: "shown" as const })),
    };
    vi.stubGlobal("catalystDesktop", desktop);
    const path = "/workspace/report.md";

    await expect(openArtifactPath(path)).resolves.toEqual({ status: "opened", path });
    await expect(openArtifactWith(path)).resolves.toEqual({ status: "shown" });
    await expect(copyArtifactPath(path)).resolves.toEqual({ status: "copied" });
    await expect(copyArtifactContent(path)).resolves.toEqual({ status: "copied", mode: "text" });
    await expect(revealArtifact(path)).resolves.toEqual({ status: "shown" });

    expect(desktop.openArtifact).toHaveBeenCalledWith(path);
    expect(desktop.openFileWith).toHaveBeenCalledWith(path);
    expect(desktop.copyFilePath).toHaveBeenCalledWith(path);
    expect(desktop.copyFileContent).toHaveBeenCalledWith(path);
    expect(desktop.revealTurnAttachment).toHaveBeenCalledWith(path);
  });

  it("throws an exact native failure instead of returning a failed union", async () => {
    vi.stubGlobal("catalystDesktop", {
      openArtifact: vi.fn(async () => ({
        status: "failed" as const,
        code: "artifact_open_failed",
        message: "The artifact could not be opened.",
        diagnostic: {
          source: "native" as const,
          rawCode: "ENOENT",
          rawMessage: "report.docx no longer exists",
        },
      })),
    });

    await expect(openArtifactPath("/workspace/report.docx")).rejects.toMatchObject({
      code: "artifact_open_failed",
      diagnostic: { rawCode: "ENOENT", rawMessage: "report.docx no longer exists" },
    });
  });
});
