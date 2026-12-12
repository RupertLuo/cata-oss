import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deleteProjectFile,
  openProjectFile,
  openProjectFileWith,
  renameProjectFile,
} from "./project-files";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("project file bridge", () => {
  it("forwards project roots and relative paths without changing their meaning", async () => {
    const desktop = {
      deleteProjectFile: vi.fn(async () => ({ status: "trashed" as const })),
      openProjectFile: vi.fn(async () => ({ status: "opened" as const })),
      openProjectFileWith: vi.fn(async () => ({ status: "cancelled" as const })),
      renameProjectFile: vi.fn(async () => ({
        status: "renamed" as const,
        relativePath: "docs/guide.md",
      })),
    };
    vi.stubGlobal("catalystDesktop", desktop);

    await expect(openProjectFile("/workspace", "docs/readme.md"))
      .resolves.toEqual({ status: "opened" });
    await expect(openProjectFileWith("/workspace", "docs/readme.md"))
      .resolves.toEqual({ status: "cancelled" });
    await expect(renameProjectFile("/workspace", "docs/readme.md", "guide.md"))
      .resolves.toEqual({ status: "renamed", relativePath: "docs/guide.md" });
    await expect(deleteProjectFile("/workspace", "docs/readme.md"))
      .resolves.toEqual({ status: "trashed" });

    expect(desktop.openProjectFile).toHaveBeenCalledWith("/workspace", "docs/readme.md");
    expect(desktop.openProjectFileWith).toHaveBeenCalledWith("/workspace", "docs/readme.md");
    expect(desktop.renameProjectFile).toHaveBeenCalledWith(
      "/workspace",
      "docs/readme.md",
      "guide.md",
    );
    expect(desktop.deleteProjectFile).toHaveBeenCalledWith("/workspace", "docs/readme.md");
  });
});
