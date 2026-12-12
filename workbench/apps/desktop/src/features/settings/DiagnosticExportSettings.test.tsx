import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DiagnosticExportSettings } from "./DiagnosticExportSettings";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("DiagnosticExportSettings", () => {
  it("explains recipients, file types and local-only saving before users choose", () => {
    vi.stubGlobal("catalystDesktop", { diagnostics: {} });
    render(<DiagnosticExportSettings />);

    const agent = screen.getByText("让本机 AI 助手排查");
    const support = screen.getByText("联系技术支持");
    expect(support.compareDocumentPosition(agent) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(screen.getByText(/保存一个脱敏诊断文件/u)).toBeInTheDocument();
    expect(screen.getByText(/含摘要和历史诊断的文件夹/u)).toBeInTheDocument();
    expect(screen.getByText(/可能涉及敏感信息/u)).toBeInTheDocument();
    expect(screen.getByText(/不会自动发送/u)).toBeInTheDocument();
    expect(screen.getByText(/不会自动过期/u)).toBeInTheDocument();
  });

  it("identifies the active export while the native dialog is pending", async () => {
    let finish!: (result: { status: "cancelled" }) => void;
    const exportBundle = vi.fn(() => new Promise<{ status: "cancelled" }>((resolve) => {
      finish = resolve;
    }));
    vi.stubGlobal("catalystDesktop", { diagnostics: { exportBundle } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));

    expect(screen.getByRole("button", { name: "正在保存…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存排查文件夹" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "复制诊断摘要" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("文件名和保存位置");
    finish({ status: "cancelled" });
    expect((await screen.findByRole("status")).textContent).toContain("已取消导出");
  });

  it("uses the path-free Main export and reports success", async () => {
    const exportBundle = vi.fn(async () => ({ status: "exported" as const }));
    vi.stubGlobal("catalystDesktop", { diagnostics: { exportBundle } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));

    expect(exportBundle).toHaveBeenCalledWith();
    expect((await screen.findByRole("status")).textContent).toContain("诊断文件已保存");
    expect(screen.getByRole("status")).toHaveTextContent("问题发生时间");
  });

  it("offers a usable next step and copyable error when export fails", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { exportBundle: vi.fn(async () => ({ status: "failed" as const, code: "diagnostics_export_failed" })) },
    });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("请重试或换一个保存位置");
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("错误代码：diagnostics_export_failed")));
    expect(screen.getByRole("button", { name: "保存诊断文件" })).toBeEnabled();
  });

  it("explains no-clobber conflicts and allows a new export attempt", async () => {
    const exportBundle = vi.fn()
      .mockResolvedValueOnce({ status: "failed" as const, code: "diagnostics_export_conflict" as const })
      .mockResolvedValueOnce({ status: "exported" as const });
    vi.stubGlobal("catalystDesktop", { diagnostics: { exportBundle } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("请选择其他名称");

    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));
    expect((await screen.findByRole("status")).textContent).toContain("诊断文件已保存");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(exportBundle).toHaveBeenCalledTimes(2);
  });

  it("uses the path-free Main local diagnosis export", async () => {
    const exportLocalDiagnosis = vi.fn(async () => ({ status: "exported" as const }));
    vi.stubGlobal("catalystDesktop", {
      diagnostics: { exportBundle: vi.fn(), exportLocalDiagnosis },
    });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存排查文件夹" }));

    expect(exportLocalDiagnosis).toHaveBeenCalledWith();
    expect((await screen.findByRole("status")).textContent).toContain("所选位置的新文件夹");
    expect(screen.getByRole("status")).toHaveTextContent("先读 summary.md");
  });

  it("turns a rejected export into a safe copyable failure and permits the other channel", async () => {
    const writeText = vi.fn(async () => undefined);
    const exportLocalDiagnosis = vi.fn(async () => ({ status: "exported" as const }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("catalystDesktop", {
      diagnostics: {
        exportBundle: vi.fn(async () => { throw new Error("private export detail"); }),
        exportLocalDiagnosis,
      },
    });
    render(<DiagnosticExportSettings />);
    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("诊断材料未能保存");
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining("private export detail"));
    fireEvent.click(screen.getByRole("button", { name: "保存排查文件夹" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("先读 summary.md"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(exportLocalDiagnosis).toHaveBeenCalledOnce();
  });

  it("copies a support summary without saving and prevents overlapping operations", async () => {
    let finish!: (result: { status: "copied" }) => void;
    const copySupportSummary = vi.fn(() => new Promise<{ status: "copied" }>((resolve) => {
      finish = resolve;
    }));
    const exportBundle = vi.fn();
    const exportLocalDiagnosis = vi.fn();
    vi.stubGlobal("catalystDesktop", { diagnostics: { copySupportSummary, exportBundle, exportLocalDiagnosis } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "复制诊断摘要" }));
    expect(copySupportSummary).toHaveBeenCalledWith();
    expect(screen.getByRole("button", { name: "正在复制…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存诊断文件" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存排查文件夹" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "保存诊断文件" }));
    expect(exportBundle).not.toHaveBeenCalled();
    expect(exportLocalDiagnosis).not.toHaveBeenCalled();
    finish({ status: "copied" });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("诊断摘要已复制"));
    expect(screen.getByRole("status")).toHaveTextContent("粘贴给技术支持");
    expect(screen.getByRole("status")).toHaveTextContent("摘要不是完整证据");
    expect(screen.getByRole("button", { name: "保存诊断文件" })).toBeEnabled();
  });

  it("enables path-free local guidance only after a successful local save", async () => {
    const copyLocalGuidance = vi.fn(async () => ({ status: "copied" as const }));
    const exportLocalDiagnosis = vi.fn(async () => ({ status: "exported" as const }));
    vi.stubGlobal("catalystDesktop", { diagnostics: { copyLocalGuidance, exportLocalDiagnosis } });
    render(<DiagnosticExportSettings />);

    expect(screen.getByRole("button", { name: "复制排查指引" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "复制排查指引" })).toHaveAccessibleDescription("请先保存文件夹，再复制含资料位置的排查指引。");
    fireEvent.click(screen.getByRole("button", { name: "复制排查指引" }));
    expect(copyLocalGuidance).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保存排查文件夹" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制排查指引" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "复制排查指引" }));
    expect(copyLocalGuidance).toHaveBeenCalledWith();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("排查指引已复制"));
    expect(screen.getByRole("status")).toHaveTextContent("先读 summary.md");
  });

  it.each([
    { status: "cancelled" as const },
    { status: "failed" as const, code: "diagnostics_export_failed" },
  ])("requires a new successful save after a local export is $status", async (result) => {
    const exportLocalDiagnosis = vi.fn()
      .mockResolvedValueOnce({ status: "exported" })
      .mockResolvedValueOnce(result);
    const copyLocalGuidance = vi.fn();
    vi.stubGlobal("catalystDesktop", { diagnostics: { exportLocalDiagnosis, copyLocalGuidance } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存排查文件夹" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制排查指引" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "保存排查文件夹" }));
    expect(screen.getByRole("button", { name: "复制排查指引" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "保存排查文件夹" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "复制排查指引" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "复制排查指引" }));
    expect(copyLocalGuidance).not.toHaveBeenCalled();
  });

  it("clears local guidance readiness when Main requires a new export", async () => {
    const copyLocalGuidance = vi.fn(async () => ({ status: "failed" as const, code: "diagnostics_local_export_required" }));
    const exportLocalDiagnosis = vi.fn(async () => ({ status: "exported" as const }));
    vi.stubGlobal("catalystDesktop", { diagnostics: { copyLocalGuidance, exportLocalDiagnosis } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "保存排查文件夹" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制排查指引" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "复制排查指引" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("保存");
    expect(screen.getByRole("button", { name: "复制排查指引" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存排查文件夹" })).toBeEnabled();
  });

  it.each(["structured", "rejected"])("offers saving after a %s clipboard failure without exposing raw errors", async (kind) => {
    const copySupportSummary = vi.fn(async () => {
      if (kind === "rejected") throw new Error("private clipboard detail");
      return { status: "failed" as const, code: "diagnostics_copy_failed" };
    });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("catalystDesktop", { diagnostics: { copySupportSummary } });
    render(<DiagnosticExportSettings />);

    fireEvent.click(screen.getByRole("button", { name: "复制诊断摘要" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("保存");
    expect(screen.getByRole("alert")).not.toHaveTextContent("private clipboard detail");
    expect(screen.getByRole("button", { name: "保存诊断文件" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("错误代码：diagnostics_copy_failed")));
    expect(writeText).toHaveBeenCalledWith(expect.not.stringContaining("private clipboard detail"));
  });

});
