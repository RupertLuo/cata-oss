import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DataHealthSettings } from "./DataHealthSettings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderUnavailable() {
  return render(<DataHealthSettings
    dataHealth={{
      backupLocation: null,
      quarantine: [],
      databases: [{ domain: "meeting", version: 5, status: "unavailable" }],
    }}
    onRefresh={vi.fn()}
  />);
}

describe("DataHealthSettings", () => {
  it("distinguishes restored functionality from retained content and keeps paths in technical details", async () => {
    const reveal = vi.fn(async () => ({ status: "shown" }));
    vi.stubGlobal("catalystDesktop", { storage: { reveal } });
    const oldContentPath = "/customer/.quarantined-data/meeting-2026-09-04";
    render(
      <DataHealthSettings
        dataHealth={{
          backupLocation: null,
          quarantine: [],
          databases: [{
            domain: "meeting",
            version: 5,
            status: "rebuilt",
            reason: `数据无法读取，原数据已完整保留在 ${oldContentPath}`,
          }],
        }}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText(/模块曾通过重建恢复功能/u)).toHaveTextContent("保留的旧内容需单独找回");
    const detail = screen.getByText(new RegExp(oldContentPath, "u")).closest("details");
    expect(detail).not.toHaveAttribute("open");
    expect(screen.getByText(/需要找回旧内容时/u)).toHaveTextContent("联系技术支持");
    fireEvent.click(screen.getByRole("button", { name: "查看保留文件夹" }));
    await waitFor(() => expect(reveal).toHaveBeenCalledWith("retained-data"));
  });

  it("keeps an incompatible upgrade unavailable without offering empty-store recovery", () => {
    render(<DataHealthSettings dataHealth={{ backupLocation: null, quarantine: [], databases: [
      { domain: "automations", version: 10, status: "unavailable", reason: "数据升级已停止：此格式尚不兼容。" },
      { domain: "meeting", version: 5, status: "read_only_degraded" },
    ] }} onRefresh={vi.fn()} />);
    expect(screen.getByText("升级已停止")).toBeInTheDocument();
    expect(screen.getByText(/请先排查兼容性或备份问题/u)).toBeInTheDocument();
    expect(screen.getByText("只读")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看并恢复" })).not.toBeInTheDocument();
  });

  it("does not treat quarantined records as authorization to delete data", () => {
    render(<DataHealthSettings
      dataHealth={{ databases: [], backupLocation: null, quarantine: [{ domain: "meeting", table: "records", count: 3 }] }}
      onRefresh={vi.fn()}
    />);
    expect(screen.getByRole("alert")).toHaveTextContent("3 条历史记录因格式不兼容暂时无法读取");
    expect(screen.getByRole("alert")).toHaveTextContent("联系技术支持");
    expect(screen.getByRole("alert")).not.toHaveTextContent("安全清理");
  });

  it("preserves native failure details for copying without recording an owned failure twice", async () => {
    const record = vi.fn();
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { record },
      dataRecovery: { recover: vi.fn(async () => ({
        status: "failed", code: "data_recovery_invalid", diagnosticRecorded: true,
        diagnostic: { source: "native", rawCode: "RECOVERY_INVALID", rawMessage: "Cannot read /Users/customer/private.db" },
      })) },
    });
    renderUnavailable();
    fireEvent.click(screen.getByRole("button", { name: "查看并恢复" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法确认数据恢复条件");
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("RECOVERY_INVALID"));
    expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining("/Users/customer"));
    expect(record).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "查看并恢复" })).toBeEnabled();
  });

  it("directs missing recoverable artifacts to support instead of retrying", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { record: vi.fn() },
      dataRecovery: { recover: vi.fn(async () => ({
        status: "failed", code: "no_recoverable_artifacts", message: "未找到可安全隔离的原数据。",
      })) },
    });
    renderUnavailable();
    fireEvent.click(screen.getByRole("button", { name: "查看并恢复" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请保留当前数据");
    expect(screen.getByRole("alert")).not.toHaveTextContent("重试");
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("错误代码：no_recoverable_artifacts")));
  });

  it("shows a rejected recovery and clears that notice when a later attempt is cancelled", async () => {
    const recover = vi.fn()
      .mockRejectedValueOnce(new Error("private recovery failure"))
      .mockResolvedValueOnce({ status: "cancelled" });
    vi.stubGlobal("catalystDesktop", { diagnostics: { record: vi.fn() }, dataRecovery: { recover } });
    renderUnavailable();
    fireEvent.click(screen.getByRole("button", { name: "查看并恢复" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("恢复操作未完成");
    expect(screen.getByRole("alert")).not.toHaveTextContent("private recovery failure");
    fireEvent.click(screen.getByRole("button", { name: "查看并恢复" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "查看并恢复" })).toBeEnabled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(recover).toHaveBeenCalledTimes(2);
  });
});
