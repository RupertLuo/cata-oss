// Boundary: typed renderer tests for authorized conversation workspace file operations.

import { afterEach, describe, expect, it, vi } from "vitest";

import type { FileRootDescriptor } from "../local-backend/contracts";
import { workspaceFileActions } from "./workspace-files";

afterEach(() => vi.unstubAllGlobals());

describe("workspace file bridge", () => {
  it("forwards only a typed root target and relative file identity", async () => {
    const desktop = {
      deleteWorkspaceFile: vi.fn(async () => ({ status: "trashed" as const })),
      openWorkspaceFile: vi.fn(async () => ({ status: "opened" as const })),
      openWorkspaceFileWith: vi.fn(async () => ({ status: "cancelled" as const })),
      readWorkspaceFileBytes: vi.fn(async () => ({
        status: "ok" as const,
        name: "readme.md",
        mimeType: "text/markdown",
        base64: "aGVsbG8=",
      })),
      renameWorkspaceFile: vi.fn(async () => ({
        status: "renamed" as const,
        relativePath: "docs/guide.md",
      })),
    };
    vi.stubGlobal("catalystDesktop", desktop);
    const root: FileRootDescriptor = {
      key: "thread:thread-1",
      kind: "taskWorkspace",
      label: "任务文件",
      target: { type: "threadWorkspace", threadId: "thread-1" },
      displayPath: "C:/managed/thread-1/w",
    };

    await workspaceFileActions.readBytes(root, "docs/readme.md");
    await workspaceFileActions.open(root, "docs/readme.md");
    await workspaceFileActions.openWithDefault(root, "docs/readme.md");
    await workspaceFileActions.rename(root, "docs/readme.md", "guide.md");
    await workspaceFileActions.delete(root, "docs/readme.md");

    expect(desktop.readWorkspaceFileBytes).toHaveBeenCalledWith(
      root.target,
      "docs/readme.md",
    );
    expect(desktop.openWorkspaceFile).toHaveBeenCalledWith(
      root.target,
      "docs/readme.md",
    );
    expect(desktop.openWorkspaceFileWith).toHaveBeenCalledWith(
      root.target,
      "docs/readme.md",
    );
    expect(desktop.renameWorkspaceFile).toHaveBeenCalledWith(
      root.target,
      "docs/readme.md",
      "guide.md",
    );
    expect(desktop.deleteWorkspaceFile).toHaveBeenCalledWith(
      root.target,
      "docs/readme.md",
    );
  });

  it("throws the exact native diagnostic for a resolved failed operation", async () => {
    vi.stubGlobal("catalystDesktop", {
      openWorkspaceFile: vi.fn(async () => ({
        status: "failed" as const,
        code: "workspace_file_open_failed",
        message: "The workspace file could not be opened.",
        diagnostic: {
          source: "electron" as const,
          rawCode: "EACCES",
          rawMessage: "access denied by workspace ACL",
        },
      })),
    });
    const root: FileRootDescriptor = {
      key: "thread:thread-1",
      kind: "taskWorkspace",
      label: "任务文件",
      target: { type: "threadWorkspace", threadId: "thread-1" },
      displayPath: "C:/managed/thread-1/w",
    };

    await expect(workspaceFileActions.open(root, "docs/readme.md")).rejects.toMatchObject({
      code: "workspace_file_open_failed",
      diagnostic: { rawCode: "EACCES", rawMessage: "access denied by workspace ACL" },
    });
  });
});
