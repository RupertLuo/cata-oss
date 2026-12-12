import { Copy, Download } from "lucide-react";
import { useRef, useState } from "react";

import type { AppFailure } from "../../presentation/customer-error";
import {
  copyLocalGuidance,
  copySupportSummary,
  exportDiagnosticBundle,
  exportLocalDiagnosis,
  recordBestEffortFailure,
} from "../../platform/error-diagnostics";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

type ExportState = "idle" | "exporting" | "exported" | "copying" | "copied" | "cancelled" | "failed";
type ExportChannel = "local" | "support";

export function DiagnosticExportSettings() {
  const [state, setState] = useState<ExportState>("idle");
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const [exportChannel, setExportChannel] = useState<ExportChannel | null>(null);
  const [operation, setOperation] = useState<"save" | "copy">("save");
  const [localGuidanceReady, setLocalGuidanceReady] = useState(false);
  const busy = useRef(false);
  const isBusy = state === "exporting" || state === "copying";

  const runExport = async (channel: ExportChannel) => {
    if (busy.current) return;
    busy.current = true;
    if (channel === "local") setLocalGuidanceReady(false);
    setOperation("save");
    setState("exporting");
    setExportChannel(channel);
    setFailure(null);
    try {
      const result = channel === "local"
        ? await exportLocalDiagnosis()
        : await exportDiagnosticBundle();
      if (result.status === "failed") setFailure(exportFailure(result.code));
      if (channel === "local" && result.status === "exported") setLocalGuidanceReady(true);
      setState(result.status);
    } catch (error) {
      // error-policy: best-effort export rejection diagnostics stay inside the settings surface
      recordBestEffortFailure("observability.export-ui", error);
      setFailure(exportFailure("diagnostics_export_failed"));
      setState("failed");
    } finally {
      busy.current = false;
    }
  };

  const runCopy = async (channel: ExportChannel) => {
    if (busy.current || (channel === "local" && !localGuidanceReady)) return;
    busy.current = true;
    setOperation("copy");
    setState("copying");
    setExportChannel(channel);
    setFailure(null);
    try {
      const result = channel === "local"
        ? await copyLocalGuidance()
        : await copySupportSummary();
      if (result.status === "failed") {
        setFailure(exportFailure(result.code));
        if (result.code === "diagnostics_local_export_required") setLocalGuidanceReady(false);
      }
      setState(result.status);
    } catch (error) {
      // error-policy: clipboard rejection diagnostics stay inside the settings surface
      recordBestEffortFailure("observability.copy-ui", error);
      setFailure(exportFailure("diagnostics_copy_failed"));
      setState("failed");
    } finally {
      busy.current = false;
    }
  };

  return (
    <div className="settings-diagnostic-exports">
      <div className="settings-diagnostic-export-row">
        <span>
          <strong>联系技术支持</strong>
          <small>先复制脱敏摘要发给技术支持；需要详细证据时，保存一个脱敏诊断文件。仅包含本次运行的诊断，不含对话正文或文件内容。</small>
        </span>
        <div className="settings-diagnostic-actions">
          <button
            className="secondary-button"
            disabled={isBusy}
            onClick={() => void runCopy("support")}
            type="button"
          >
            <Copy aria-hidden="true" size={15} />
            {state === "copying" && exportChannel === "support" ? "正在复制…" : "复制诊断摘要"}
          </button>
          <button
            className="secondary-button"
            disabled={isBusy}
            onClick={() => void runExport("support")}
            type="button"
          >
            <Download aria-hidden="true" size={15} />
            {state === "exporting" && exportChannel === "support" ? "正在保存…" : "保存诊断文件"}
          </button>
        </div>
      </div>
      <div className="settings-diagnostic-export-row">
        <span>
          <strong>让本机 AI 助手排查</strong>
          <small>保存一个含摘要和历史诊断的文件夹，可能涉及敏感信息。仅供你信任的本机 AI 助手使用，请勿公开分享。</small>
        </span>
        <div className="settings-diagnostic-actions">
          <button
            className="secondary-button"
            disabled={isBusy}
            onClick={() => void runExport("local")}
            type="button"
          >
            <Download aria-hidden="true" size={15} />
            {state === "exporting" && exportChannel === "local" ? "正在生成…" : "保存排查文件夹"}
          </button>
          <button
            aria-describedby="settings-local-guidance-hint"
            className="secondary-button"
            disabled={isBusy || !localGuidanceReady}
            onClick={() => void runCopy("local")}
            type="button"
          >
            <Copy aria-hidden="true" size={15} />
            {state === "copying" && exportChannel === "local" ? "正在复制…" : "复制排查指引"}
          </button>
          <small id="settings-local-guidance-hint">
            {localGuidanceReady ? "复制后粘贴给你信任的本机 AI 助手。" : "请先保存文件夹，再复制含资料位置的排查指引。"}
          </small>
        </div>
      </div>
      <p className="settings-muted">复制内容会写入剪贴板，不会自动发送。文件只保存到本机，保存的副本不会自动过期，请在问题处理完后按需保管。</p>
      {failure ? (
        <ErrorNotice
          context={operation === "copy"
            ? exportChannel === "local" ? "复制本机排查指引" : "复制技术支持摘要"
            : exportChannel === "local" ? "保存本机排查资料" : "保存技术支持诊断"}
          failure={failure}
        />
      ) : null}
      <span className="settings-muted" role="status">{exportMessage(state, exportChannel)}</span>
    </div>
  );
}

function exportMessage(
  state: ExportState,
  exportingChannel: ExportChannel | null,
): string {
  switch (state) {
    case "exporting": return exportingChannel === "local"
      ? "正在准备排查资料，请在弹出的窗口中选择保存位置；系统会在其中新建一个文件夹。"
      : "请在弹出的窗口中选择诊断文件的文件名和保存位置。";
    case "exported": return exportingChannel === "local"
      ? "排查资料已保存到所选位置的新文件夹。请让本机 AI 助手先读 summary.md，再按需读取详细记录。"
      : "诊断文件已保存。请交给技术支持，并附上问题发生时间、当时的操作和错误提示。";
    case "copying": return "正在复制到剪贴板…";
    case "copied": return exportingChannel === "local"
      ? "排查指引已复制。请粘贴给你信任的本机 AI 助手，让它先读 summary.md，再按需读取详细记录。"
      : "诊断摘要已复制。请粘贴给技术支持，并补充问题发生时间和当时的操作。摘要不是完整证据，深入排查时请保存诊断文件。";
    case "cancelled": return "已取消导出，原诊断保持不变。";
    case "failed": return "";
    case "idle": return "请选择符合你排查方式的诊断材料。";
  }
}

function exportFailure(code: string): AppFailure {
  return {
    code,
    message: "诊断材料未能保存。",
    action: null,
    status: null,
    retryable: null,
    diagnostic: null,
  };
}
