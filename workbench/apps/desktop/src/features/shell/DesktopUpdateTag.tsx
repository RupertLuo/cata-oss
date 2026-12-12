import { Download, RefreshCw, RotateCw } from "lucide-react";

import type { DesktopUpdateState } from "../../state/desktop-update";

export function DesktopUpdateTag({
  onCheck,
  onPrepareInstall,
  onRetryRecovery,
  installDeferred = false,
  update,
}: {
  onCheck: () => unknown;
  onPrepareInstall: () => unknown;
  onRetryRecovery?: () => unknown;
  installDeferred?: boolean;
  update: DesktopUpdateState;
}) {
  if (update.state === "idle" || update.state === "checking"
    || (update.state === "failed" && update.recoveryRequired !== true)) return null;

  const presentation = (() => {
    switch (update.state) {
      case "available":
        return { disabled: false, icon: Download, label: "更新", onClick: onCheck };
      case "downloading":
        return {
          disabled: true,
          icon: RefreshCw,
          label: `更新中 ${update.progressPercent ?? 0}%`,
          onClick: undefined,
        };
      case "ready":
        return { disabled: false, icon: RotateCw, label: "重启更新", onClick: onPrepareInstall };
      case "confirming":
        return { disabled: true, icon: RotateCw, label: "等待确认", onClick: undefined };
      case "installing":
        return { disabled: true, icon: RefreshCw, label: "正在重启", onClick: undefined };
      case "recovering":
        return { disabled: true, icon: RefreshCw, label: "正在恢复", onClick: undefined };
      case "handoffUnknown":
        return { disabled: true, icon: RefreshCw, label: "正在退出", onClick: undefined };
      case "failed":
        return { disabled: false, icon: RefreshCw, label: "重试恢复", onClick: onRetryRecovery };
      default:
        return null;
    }
  })();
  if (!presentation) return null;
  const Icon = presentation.icon;
  const tag = (
    <button
      className="desktop-update-tag"
      disabled={presentation.disabled || (update.state === "ready" && installDeferred)}
      onClick={presentation.onClick}
      type="button"
    >
      <Icon aria-hidden="true" size={14} />
      <span>{presentation.label}</span>
    </button>
  );
  return tag;
}
