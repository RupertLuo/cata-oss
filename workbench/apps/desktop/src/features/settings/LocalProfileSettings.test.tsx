// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalProfilesSnapshot } from "../../local-backend/contracts";
import { LocalProfileSettings } from "./LocalProfileSettings";

const SNAPSHOT: LocalProfilesSnapshot = {
  activeAccountId: "user_829b8fb46ad86eeb",
  configuredAccountId: null,
  effectiveNextAccountId: "user_829b8fb46ad86eeb",
  selectionMode: "auto",
  restartRequired: false,
  profiles: [
    {
      accountId: "user_829b8fb46ad86eeb",
      threadCount: 125,
      projectCount: 4,
      artifactCount: 957,
      meetingCount: 15,
      todoCount: 0,
      isCurrent: true,
      isDefaultLocal: false,
      isLegacyOwner: true,
      isLastActive: true,
    },
    {
      accountId: "local",
      threadCount: 0,
      projectCount: 0,
      artifactCount: 0,
      meetingCount: 0,
      todoCount: 0,
      isCurrent: false,
      isDefaultLocal: true,
      isLegacyOwner: false,
      isLastActive: false,
    },
  ],
};

afterEach(cleanup);

describe("LocalProfileSettings", () => {
  it("renders the active historical profile summary and counts", async () => {
    const readLocalProfiles = vi.fn(async () => SNAPSHOT);
    const selectLocalProfile = vi.fn(async () => SNAPSHOT);

    render(
      <LocalProfileSettings
        onReadLocalProfiles={readLocalProfiles}
        onSelectLocalProfile={selectLocalProfile}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("user_829b8fb46ad86eeb")).toBeTruthy();
    });
    expect(screen.getByText(/自动识别 · 125 对话/)).toBeTruthy();
    expect(screen.getByText(/15 会议/)).toBeTruthy();
  });

  it("shows a restart notice when the next startup profile differs from active", async () => {
    const readLocalProfiles = vi.fn(async () => ({
      ...SNAPSHOT,
      configuredAccountId: "local",
      effectiveNextAccountId: "local",
      selectionMode: "manual" as const,
      restartRequired: true,
    }));
    const selectLocalProfile = vi.fn(async () => SNAPSHOT);

    render(
      <LocalProfileSettings
        onReadLocalProfiles={readLocalProfiles}
        onSelectLocalProfile={selectLocalProfile}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("local");
    });
  });
});
