// Boundary: Renderer tests for project-directory dialog adapters.

import { describe, expect, it, vi } from "vitest";

import { createProjectDirectory, pickProjectDirectory } from "./project-picker";

describe("pickProjectDirectory", () => {
  it("returns null when the native picker is cancelled", async () => {
    const dialog = vi.fn(async () => null);
    await expect(pickProjectDirectory(dialog)).resolves.toBeNull();
    expect(dialog).toHaveBeenCalledWith({ directory: true, multiple: false });
  });

  it.each([
    ["D:\\work\\alpha", "alpha"],
    ["/home/user/beta", "beta"],
    ["D:\\", "D:"],
  ])("derives only a suggested name from %s", async (root, suggestedName) => {
    await expect(pickProjectDirectory(async () => root)).resolves.toEqual({
      root,
      suggestedName,
    });
  });

  it("raises the exact native chooser diagnostic", async () => {
    await expect(pickProjectDirectory(async () => ({
      status: "failed",
      code: "directory_pick_failed",
      message: "The directory chooser could not be opened.",
      diagnostic: {
        source: "electron",
        rawCode: "E_DIALOG",
        rawMessage: "native directory chooser initialization failed",
      },
    }))).rejects.toMatchObject({
      code: "directory_pick_failed",
      diagnostic: {
        source: "electron",
        rawMessage: "native directory chooser initialization failed",
      },
    });
  });
});

describe("createProjectDirectory", () => {
  it("returns the created directory with a suggested project name", async () => {
    await expect(createProjectDirectory(async () => ({
      status: "created",
      root: "/workspace/New Project",
    }))).resolves.toEqual({
      root: "/workspace/New Project",
      suggestedName: "New Project",
    });
  });

  it("returns null when creation is cancelled and rejects stable host failures", async () => {
    await expect(createProjectDirectory(async () => ({ status: "cancelled" }))).resolves.toBeNull();
    await expect(createProjectDirectory(async () => ({
      status: "failed",
      code: "project_directory_exists",
    }))).rejects.toThrow("project_directory_exists");
  });
});
