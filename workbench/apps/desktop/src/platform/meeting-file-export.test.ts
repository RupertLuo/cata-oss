import { describe, expect, it, vi } from "vitest";

import type { MeetingFileResource } from "../local-backend/meeting";
import { exportMeetingFile } from "./meeting-file-export";

describe("exportMeetingFile", () => {
  it("reuses the trusted native read and save flow", async () => {
    const read = vi.fn(async () => ({
      status: "ok" as const,
      base64: "ZG9jeA==",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }));
    const save = vi.fn(async () => ({ status: "saved" as const, path: "/exports/minutes.docx" }));

    await expect(exportMeetingFile(file(), read, save)).resolves.toEqual({
      status: "saved",
      path: "/exports/minutes.docx",
    });
    expect(read).toHaveBeenCalledWith("/trusted/minutes.docx");
    expect(save).toHaveBeenCalledWith("详细版会议纪要.docx", "ZG9jeA==");
  });

  it("exports recordings through the same trusted read and save flow", async () => {
    const read = vi.fn(async () => ({
      status: "ok" as const,
      base64: "d2F2",
      mimeType: "audio/wav",
    }));
    const save = vi.fn(async () => ({ status: "saved" as const, path: "/exports/mic.wav" }));

    await expect(exportMeetingFile(
      {
        ...file(),
        exportPath: "/trusted/mic.wav",
        kind: "recording",
        mimeType: "audio/wav",
        name: "mic.wav",
        previewPath: null,
      },
      read,
      save,
    )).resolves.toEqual({ status: "saved", path: "/exports/mic.wav" });
    expect(read).toHaveBeenCalledWith("/trusted/mic.wav");
    expect(save).toHaveBeenCalledWith("mic.wav", "d2F2");
  });

  it("rejects missing paths and failed trusted reads", async () => {
    const read = vi.fn(async () => ({
      status: "failed" as const,
      code: "file_read_failed",
      message: "The meeting file could not be read.",
      diagnostic: {
        source: "electron" as const,
        rawCode: "ENOENT",
        rawMessage: "the exported meeting file no longer exists",
      },
    }));
    const save = vi.fn();
    await expect(exportMeetingFile(
      { ...file(), exportPath: null, kind: "recording" },
      read,
      save,
    )).rejects.toThrow("meeting_file_not_exportable");
    await expect(exportMeetingFile(file(), read, save)).rejects.toMatchObject({
      code: "file_read_failed",
      message: "The meeting file could not be read.",
      diagnostic: {
        source: "electron",
        rawCode: "ENOENT",
        rawMessage: "the exported meeting file no longer exists",
        rawAction: null,
      },
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects a failed trusted save with its exact native diagnostic", async () => {
    const read = vi.fn(async () => ({
      status: "ok" as const,
      base64: "ZG9jeA==",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }));
    const save = vi.fn(async () => ({
      status: "failed" as const,
      code: "artifact_save_failed",
      message: "The meeting file could not be saved.",
      diagnostic: {
        source: "electron" as const,
        rawCode: "EACCES",
        rawMessage: "the selected destination is not writable",
      },
    }));

    await expect(exportMeetingFile(file(), read, save)).rejects.toMatchObject({
      code: "artifact_save_failed",
      message: "The meeting file could not be saved.",
      diagnostic: {
        source: "electron",
        rawCode: "EACCES",
        rawMessage: "the selected destination is not writable",
        rawAction: null,
      },
    });
  });
});

function file(): MeetingFileResource {
  return {
    byteSize: 42,
    createdAtMs: 1,
    exportPath: "/trusted/minutes.docx",
    fileId: "a".repeat(32),
    kind: "minutes",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    name: "详细版会议纪要.docx",
    previewPath: "/trusted/minutes.docx",
  };
}
