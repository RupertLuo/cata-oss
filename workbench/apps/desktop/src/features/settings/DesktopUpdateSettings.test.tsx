import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopUpdateState } from "../../state/desktop-update";
import { DesktopUpdateSettings } from "./DesktopUpdateSettings";

afterEach(cleanup);

describe("DesktopUpdateSettings", () => {
  const preferenceProps = {
    onReadPreferences: vi.fn(async () => ({
      automaticChecks: true,
      backgroundDownloads: true,
    })),
    onSavePreferences: vi.fn(async (value) => value),
  };

  it("owns manual checks and reports that the installed version is current", async () => {
    const onCheck = vi.fn(async () => undefined);
    render(<DesktopUpdateSettings {...preferenceProps} onCheck={onCheck} update={{ state: "idle" }} />);

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));

    expect(onCheck).toHaveBeenCalledOnce();
    expect(await screen.findByRole("status")).toHaveTextContent("当前已是最新版本");
  });

  it("keeps background check failures in Settings with a retry action", () => {
    render(
      <DesktopUpdateSettings
        {...preferenceProps}
        onCheck={vi.fn()}
        update={{ state: "failed", retryable: true }}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("暂时无法检查更新");
    expect(screen.getByRole("button", { name: "重新检查" })).toBeVisible();
  });

  it.each([
    ["confirming", {
      state: "confirming",
      version: "0.2.1",
      readiness: { schemaVersion: 1, complete: true, categories: [] },
    }],
    ["installing", { state: "installing", version: "0.2.1" }],
    ["recovering", { state: "recovering", version: "0.2.1" }],
    ["handoffUnknown", { state: "handoffUnknown", version: "0.2.1" }],
    ["recoveryRequired", { state: "failed", retryable: true, recoveryRequired: true }],
  ] satisfies Array<[string, DesktopUpdateState]>)(
    "disables checks and preferences while update state is %s",
    async (_label, update) => {
      const onCheck = vi.fn();
      const onSavePreferences = vi.fn(async (value) => value);
      render(
        <DesktopUpdateSettings
          {...preferenceProps}
          onCheck={onCheck}
          onSavePreferences={onSavePreferences}
          update={update}
        />,
      );

      const automaticChecks = await screen.findByRole("switch", { name: "自动检查更新" });
      const backgroundDownloads = screen.getByRole("switch", { name: "后台下载更新" });
      expect(screen.getByRole("button")).toBeDisabled();
      expect(automaticChecks).toHaveAttribute("aria-disabled", "true");
      expect(backgroundDownloads).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(automaticChecks);
      fireEvent.click(backgroundDownloads);
      expect(onCheck).not.toHaveBeenCalled();
      expect(onSavePreferences).not.toHaveBeenCalled();
    },
  );

  it("restores the previous preference when durable persistence is uncertain", async () => {
    const onSavePreferences = vi.fn(async () => {
      throw Object.assign(
        new Error("Desktop update preferences may be visible but were not proven durable."),
        { code: "UPDATE_PREFERENCES_COMMIT_OUTCOME_UNCERTAIN" },
      );
    });
    render(
      <DesktopUpdateSettings
        {...preferenceProps}
        onCheck={vi.fn()}
        onSavePreferences={onSavePreferences}
        update={{ state: "idle" }}
      />,
    );
    const automaticChecks = await screen.findByRole("switch", { name: "自动检查更新" });

    fireEvent.click(automaticChecks);

    expect(onSavePreferences).toHaveBeenCalledWith({
      automaticChecks: false,
      backgroundDownloads: true,
    });
    await waitFor(() => expect(automaticChecks).toBeChecked());
  });
});
