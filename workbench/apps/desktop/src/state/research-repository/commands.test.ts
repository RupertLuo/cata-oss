import { describe, expect, it, vi } from "vitest";

import type { EventEnvelope } from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createWorkbenchStore } from "../workbench-store";
import { ResearchRepositoryCommands } from "./commands";

function event(kind: string, payload: unknown = {}): EventEnvelope {
  return {
    serviceInstanceId: "service-1",
    sequence: 1,
    revision: 1,
    kind,
    payload,
  };
}

describe("ResearchRepositoryCommands", () => {
  it("routes only broker report progress to the broker reports controller", () => {
    const commands = new ResearchRepositoryCommands({
      researchRepository: { brokerReports: {} },
    } as LocalApiClient, createWorkbenchStore());
    const downloadProgress = vi.spyOn(commands.brokerReports, "handleDownloadProgress");
    const openProgress = vi.spyOn(commands.brokerReports, "handleOpenProgress");
    const downloadPayload = {
      reportId: "report-1",
      receivedBytes: 512,
      totalBytes: 1024,
    };
    const openPayload = {
      loadId: "broker-report-open-1",
      ...downloadPayload,
    };

    commands.acceptAppliedEvents([
      event("selectedChannel.wechat.updated"),
      event("researchRepository.brokerReports.updated"),
      event("researchRepository.brokerReports.downloadProgress", downloadPayload),
      event("researchRepository.brokerReports.openProgress", openPayload),
      event("thread.updated"),
    ]);

    expect(downloadProgress).toHaveBeenCalledOnce();
    expect(downloadProgress).toHaveBeenCalledWith(downloadPayload);
    expect(openProgress).toHaveBeenCalledOnce();
    expect(openProgress).toHaveBeenCalledWith(openPayload);
  });
});
