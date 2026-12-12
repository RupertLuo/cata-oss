// Boundary: WorkbenchCommands meeting-transcription facade delegation and authoritative state.

import { describe, expect, it, vi } from "vitest";

import type { LocalApiClient } from "../local-backend/local-api-client";
import type { MeetingClient } from "../local-backend/meeting";
import type { ResearchRepositoryClients } from "../local-backend/research-repository";
import type { SelectedChannelClients } from "../local-backend/selected-channel";
import type { TransferStationClient } from "../local-backend/transfer-station";
import { WorkbenchCommands } from "./commands";
import { createWorkbenchStore } from "./workbench-store";

function client(overrides: Partial<LocalApiClient> = {}): LocalApiClient {
  return {
    selectedChannel: {
      followedCompanies: {} as SelectedChannelClients["followedCompanies"],
      home: {} as SelectedChannelClients["home"],
      rss: {} as SelectedChannelClients["rss"],
      wechat: {} as SelectedChannelClients["wechat"],
    },
    researchRepository: {
      brokerReports: {} as ResearchRepositoryClients["brokerReports"],
    },
    transferStation: {} as TransferStationClient,
    meeting: {} as MeetingClient,
    readMeetingTranscription: vi.fn(),
    startMeetingTranscription: vi.fn(),
    stopMeetingTranscription: vi.fn(),
    abortMeetingTranscription: vi.fn(),
    ...overrides,
  } as unknown as LocalApiClient;
}

describe("WorkbenchCommands meeting transcription", () => {
  it("reads, starts, and stops with authoritative state", async () => {
    const idle = {
      sessionId: null, source: null, state: "idle" as const, elapsedMs: 0,
      inputName: null, progress: null, segments: [], transcriptPath: null,
      recordingAvailable: false, errorCode: null,
    };
    const recording = {
      sessionId: "meeting-1", source: "onlineLive" as const, state: "recording" as const,
      elapsedMs: 10, inputName: null, progress: null, segments: [], transcriptPath: null,
      recordingAvailable: false, errorCode: null,
    };
    const completed = {
      ...recording,
      state: "completed" as const,
      transcriptPath: "/isolated/meeting-1/agent-transcript.md",
    };
    const readMeetingTranscription = vi.fn(async () => idle);
    const startMeetingTranscription = vi.fn(async () => recording);
    const stopMeetingTranscription = vi.fn(async () => completed);
    const store = createWorkbenchStore();
    const commands = new WorkbenchCommands(client({
      readMeetingTranscription,
      startMeetingTranscription,
      stopMeetingTranscription,
    }), store, (prefix) => `${prefix}-request`);

    await commands.readMeetingTranscription();
    await commands.startMeetingTranscription({ source: "onlineLive" });
    await commands.stopMeetingTranscription();

    expect(startMeetingTranscription).toHaveBeenCalledWith(
      { source: "onlineLive" },
      "meeting-transcription-start-request",
    );
    expect(stopMeetingTranscription).toHaveBeenCalledWith(
      "meeting-transcription-stop-request",
    );
    expect(store.getState().meetingTranscription).toEqual(completed);
  });

  it("keeps the authoritative active state when abort rejects", async () => {
    const recording = {
      sessionId: "meeting-1", source: "onlineLive" as const, state: "recording" as const,
      elapsedMs: 10, inputName: null, progress: null, segments: [], transcriptPath: null,
      recordingAvailable: false, errorCode: null,
    };
    const abortMeetingTranscription = vi.fn(async () => {
      throw new Error("injected abort failure");
    });
    const store = createWorkbenchStore();
    store.setState({ meetingTranscription: recording });
    const commands = new WorkbenchCommands(client({ abortMeetingTranscription }), store);

    await expect(commands.abortMeetingTranscription()).rejects.toThrow("injected abort failure");
    expect(store.getState().meetingTranscription).toEqual(recording);
  });
});
