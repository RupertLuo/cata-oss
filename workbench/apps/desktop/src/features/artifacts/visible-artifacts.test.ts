import { describe, expect, it } from "vitest";

import type { ArtifactResource } from "../../local-backend/contracts";
import { visibleArtifacts } from "./visible-artifacts";

function artifact(
  id: string,
  completionStatus: ArtifactResource["completionStatus"],
): ArtifactResource {
  return {
    id,
    digest: id.padEnd(64, "a"),
    name: `${id}.docx`,
    size: 42,
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    materializedPath: `/artifacts/${id}.docx`,
    sourceRelativePath: `${id}.docx`,
    captureKind: "autoCreated",
    completionStatus,
    createdAt: 10,
    finalizedAt: 11,
    provenance: {
      threadId: "thread-1",
      turnId: "turn-1",
      quickstartId: null,
      configVersion: null,
      skillReleases: [],
    },
  };
}

describe("visibleArtifacts", () => {
  it("keeps complete artifacts and excludes incomplete artifacts", () => {
    const complete = artifact("complete", "complete");
    const incomplete = artifact("incomplete", "incomplete");

    expect(visibleArtifacts([incomplete, complete])).toEqual([complete]);
  });
});
