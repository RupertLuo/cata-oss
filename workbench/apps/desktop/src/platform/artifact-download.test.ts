import { describe, expect, it, vi } from "vitest";

import { downloadArtifact } from "./artifact-download";

describe("downloadArtifact", () => {
  it("delegates the artifact identity without loading its bytes into Renderer", async () => {
    const save = vi.fn(async () => ({ status: "saved" as const, path: "/tmp/report.md" }));

    await expect(downloadArtifact(
      {},
      { id: "artifact-1", name: "report.md" },
      save,
    )).resolves.toEqual({ status: "saved", path: "/tmp/report.md" });
    expect(save).toHaveBeenCalledWith("artifact-1", "report.md");
  });

  it("throws the exact native save diagnostic while preserving cancellation", async () => {
    const failedSave = vi.fn(async () => ({
      status: "failed" as const,
      code: "artifact_save_failed",
      message: "The artifact could not be saved.",
      diagnostic: {
        source: "native" as const,
        rawCode: "EACCES",
        rawMessage: "destination is read only",
      },
    }));

    await expect(downloadArtifact(
      {},
      { id: "artifact-1", name: "report.md" },
      failedSave,
    )).rejects.toMatchObject({
      code: "artifact_save_failed",
      diagnostic: { rawCode: "EACCES", rawMessage: "destination is read only" },
    });
    await expect(downloadArtifact(
      {},
      { id: "artifact-1", name: "report.md" },
      vi.fn(async () => ({ status: "cancelled" as const })),
    )).resolves.toEqual({ status: "cancelled" });
  });
});
