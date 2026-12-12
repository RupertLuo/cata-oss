// Core regression: settings edits, submit payload and usable UI after action rejection.
// Fixture owner/isolation: this file owns settings samples, DOM and action stubs.
// Trigger: changes to settings view or submit/error handling.
// Minimum entry: pnpm --dir apps/desktop exec vitest run src/features/settings/SettingsPage.test.tsx
// Does not prove Backend authorization, real Desktop or native platform behavior.

// Boundary: Renderer tests for settings presentation, local preferences, and Local Backend delegation.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACTION_CONFIRMATION_STORAGE_KEY,
  ActionConfirmationProvider,
} from "./action-confirmation-preference";
import { runSettingsAction, SettingsPage } from "./SettingsPage";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const settings = {
  revision: 4,
  appearance: { theme: "catalyst" as const, language: "zh-CN" as const },
  privacy: { showReasoning: true },
  permissions: {
    approvalPolicy: "onRequest" as const,
    sandbox: "workspaceWrite" as const,
  },
};

const settingsFailure = {
  status: 409,
  code: "settings_revision_conflict",
  message: "Settings changed in another window.",
  action: "Review the refreshed settings and retry.",
  retryable: true,
  diagnostic: {
    source: "local-core" as const,
    rawCode: "SETTINGS_STALE",
    rawMessage: "Expected revision 4 but found 5.",
    rawAction: null,
  },
};

const diagnosticsFailure = {
  ...settingsFailure,
  status: 503,
  code: "runtime_diagnostics_failed",
  message: "Runtime diagnostics are unavailable.",
  action: "Reconnect Cata Local Backend and retry diagnostics.",
  diagnostic: {
    source: "runtime" as const,
    rawCode: "CHANNEL_CLOSED",
    rawMessage: "The diagnostic channel closed.",
    rawAction: "Restart the runtime.",
  },
};

function choose(label: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  const target = screen.getByRole("option", { name: option });
  fireEvent.pointerDown(target, { pointerType: "mouse" });
  fireEvent.click(target);
}

describe("SettingsPage", () => {
  it("renders settings and diagnostics failures with separate detailed notices", () => {
    render(
      <SettingsPage
        diagnostics={null}
        diagnosticsFailure={diagnosticsFailure}
        failure={settingsFailure}
        onClose={vi.fn()}
        onRefreshDiagnostics={vi.fn()}
        onSave={vi.fn()}
        refreshingDiagnostics={false}
        saving={false}
        settings={settings}
      />,
    );

    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("设置已在其他窗口更新。");
    expect(alerts[0]).not.toHaveTextContent(settingsFailure.message);
    expect(alerts[0]).not.toHaveTextContent("SETTINGS_STALE");
    expect(screen.getByText("SETTINGS_STALE")).not.toBeVisible();
    expect(alerts[1]).toHaveTextContent("运行诊断暂时不可用。");
    expect(alerts[1]).not.toHaveTextContent(diagnosticsFailure.message);
    expect(alerts[1]).not.toHaveTextContent("The diagnostic channel closed.");
  });

  it("turns rejected UI actions into a settled promise", async () => {
    await expect(runSettingsAction(async () => {
      throw new Error("raw action failure");
    })).resolves.toBeUndefined();
  });

  it("saves a complete safe draft and requires full-access confirmation", () => {
    const onSave = vi.fn();
    render(
      <SettingsPage
        diagnostics={null}
        failure={null}
        onClose={vi.fn()}
        onRefreshDiagnostics={vi.fn()}
        onSave={onSave}
        refreshingDiagnostics={false}
        saving={false}
        settings={settings}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: /Cata 深色/ }));
    choose("语言", "English");
    fireEvent.click(screen.getByRole("switch", { name: "显示推理过程" }));
    choose("默认审批策略", "不主动请求审批");
    choose("默认权限范围", "完整访问");

    expect(screen.getByRole("button", { name: "保存设置" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存设置" }))
      .toHaveClass("settings-primary-button");
    fireEvent.click(screen.getByRole("checkbox", { name: "我了解完整访问权限的风险" }));
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));

    expect(onSave).toHaveBeenCalledWith({
      expectedRevision: 4,
      appearance: { theme: "catalyst-dark", language: "en-US" },
      privacy: { showReasoning: false },
      permissions: { approvalPolicy: "never", sandbox: "dangerFullAccess" },
      confirmDangerousAccess: true,
    });
  });

  it("does not require repeated danger confirmation for an existing full-access setting", () => {
    const onSave = vi.fn();
    render(
      <SettingsPage
        diagnostics={null}
        failure={null}
        onClose={vi.fn()}
        onRefreshDiagnostics={vi.fn()}
        onSave={onSave}
        refreshingDiagnostics={false}
        saving={false}
        settings={{
          ...settings,
          permissions: { ...settings.permissions, sandbox: "dangerFullAccess" },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: /Cata 深色/ }));
    expect(screen.queryByRole("checkbox", { name: "我了解完整访问权限的风险" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存设置" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      confirmDangerousAccess: false,
      permissions: expect.objectContaining({ sandbox: "dangerFullAccess" }),
    }));
  });

  it("persists the operation confirmation preference without sending a Local Backend settings update", () => {
    const onSave = vi.fn();
    render(
      <ActionConfirmationProvider>
        <SettingsPage
          diagnostics={null}
          failure={null}
          onClose={vi.fn()}
          onRefreshDiagnostics={vi.fn()}
          onSave={onSave}
          refreshingDiagnostics={false}
          saving={false}
          settings={settings}
        />
      </ActionConfirmationProvider>,
    );

    fireEvent.click(screen.getByRole("switch", { name: "操作前确认" }));
    expect(screen.getByRole("button", { name: "保存设置" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));

    expect(onSave).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(ACTION_CONFIRMATION_STORAGE_KEY)).toBe("false");
  });

  it("shows only bounded runtime diagnostics and refreshes explicitly", () => {
    const onRefresh = vi.fn();
    render(
      <SettingsPage
        diagnostics={{
          runtime: "catalyst-app-server",
          apiVersion: "v1",
          privateProtocolVersion: 36,
          productState: "ready",
          platform: "macos",
          architecture: "arm64",
          checks: [
            { id: "localApi", status: "pass", code: "local_api_ready" },
            { id: "privateProtocol", status: "pass", code: "private_protocol_ready" },
          ],
        }}
        diagnosticsFailure={diagnosticsFailure}
        failure={settingsFailure}
        onClose={vi.fn()}
        onRefreshDiagnostics={onRefresh}
        onSave={vi.fn()}
        refreshingDiagnostics={false}
        saving={false}
        settings={settings}
      />,
    );

    expect(screen.getByText("catalyst-app-server")).not.toBeVisible();
    fireEvent.click(screen.getByText("查看技术状态"));
    expect(screen.getByText("catalyst-app-server")).toBeVisible();
    expect(screen.getByText("macos · arm64")).toBeVisible();
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent("设置已在其他窗口更新。");
    expect(alerts[1]).toHaveTextContent("运行诊断暂时不可用。");
    expect(document.body).not.toHaveTextContent("token");
    fireEvent.click(screen.getByRole("button", { name: "刷新运行状态" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("contains rejected save and refresh actions", async () => {
    render(
      <SettingsPage
        diagnostics={null}
        failure={null}
        onClose={vi.fn()}
        onRefreshDiagnostics={vi.fn(async () => {
          throw new Error("raw diagnostics failure");
        })}
        onSave={vi.fn(async () => {
          throw new Error("raw save failure");
        })}
        refreshingDiagnostics={false}
        saving={false}
        settings={settings}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "刷新运行状态" }));
      fireEvent.click(screen.getByRole("radio", { name: /Cata 深色/ }));
      fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    });

    expect(screen.getByRole("region", { name: "设置" })).toBeVisible();
  });
});
