import { describe, expect, it, vi } from "vitest";

import { showProjectInFolder } from "./project-location";

describe("showProjectInFolder", () => {
  it("passes the registered project root to the desktop bridge", async () => {
    const show = vi.fn(async () => ({ status: "shown" as const }));
    vi.stubGlobal("catalystDesktop", { showProjectInFolder: show });
    await expect(showProjectInFolder({
      id: "project-1",
      name: "Alpha",
      root: "/work/alpha",
      createdAt: 1,
      updatedAt: 1,
    })).resolves.toEqual({ status: "shown" });
    expect(show).toHaveBeenCalledWith("/work/alpha");
  });
});
