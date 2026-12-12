import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

import type {
  DesktopUpdatePreferences,
  DesktopUpdateState,
} from "../../state/desktop-update";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystSwitch } from "../../ui/components/form/CatalystSwitch";

export function DesktopUpdateSettings({
  onCheck,
  onReadPreferences,
  onSavePreferences,
  update,
}: {
  onCheck: () => Promise<unknown> | unknown;
  onReadPreferences: () => Promise<DesktopUpdatePreferences>;
  onSavePreferences: (preferences: DesktopUpdatePreferences) => Promise<DesktopUpdatePreferences>;
  update: DesktopUpdateState;
}) {
  const [checking, setChecking] = useState(false);
  const [manualChecked, setManualChecked] = useState(false);
  const [preferences, setPreferences] = useState<DesktopUpdatePreferences | null>(null);
  useEffect(() => {
    let active = true;
    void onReadPreferences()
      .then((value) => { if (active) setPreferences(value); })
      .catch((error) => recordFailure("desktop-update.preferences.read", error));
    return () => { active = false; };
  }, [onReadPreferences]);
  const updatePreference = async (next: DesktopUpdatePreferences) => {
    const previous = preferences;
    setPreferences(next);
    try {
      setPreferences(await onSavePreferences(next));
    } catch (error) {
      setPreferences(previous);
      recordFailure("desktop-update.preferences.save", error);
    }
  };
  const runCheck = async () => {
    setChecking(true);
    setManualChecked(false);
    try {
      await onCheck();
      setManualChecked(true);
    } catch (error) {
      recordFailure("desktop-update.manual-check", error);
      setManualChecked(true);
    } finally {
      setChecking(false);
    }
  };
  const installProtected = update.state === "confirming"
    || update.state === "installing"
    || update.state === "recovering"
    || update.state === "handoffUnknown"
    || (update.state === "failed" && update.recoveryRequired === true);
  const busy = checking || update.state === "downloading" || update.state === "ready"
    || installProtected;

  return (
    <>
      {preferences ? (
        <div className="settings-update-preferences">
          <label className="settings-check-row">
            <CatalystSwitch.Root
              checked={preferences.automaticChecks}
              disabled={installProtected}
              onCheckedChange={(automaticChecks) => void updatePreference({
                ...preferences,
                automaticChecks,
              })}
            >
              <CatalystSwitch.Thumb />
            </CatalystSwitch.Root>
            <span>自动检查更新</span>
          </label>
          <label className="settings-check-row">
            <CatalystSwitch.Root
              checked={preferences.backgroundDownloads}
              disabled={installProtected}
              onCheckedChange={(backgroundDownloads) => void updatePreference({
                ...preferences,
                backgroundDownloads,
              })}
            >
              <CatalystSwitch.Thumb />
            </CatalystSwitch.Root>
            <span>后台下载更新</span>
          </label>
        </div>
      ) : null}
    <div className="settings-runtime-row">
      <button
        className="secondary-button"
        disabled={busy}
        onClick={() => void runCheck()}
        type="button"
      >
        <RefreshCw aria-hidden="true" size={15} />
        {update.state === "available"
          ? "下载更新"
          : update.state === "failed"
          ? update.recoveryRequired ? "恢复未完成" : "重新检查"
          : "检查更新"}
      </button>
      <span className="settings-muted" role="status">
        {desktopUpdateMessage({ checking, manualChecked, preferences, update })}
      </span>
    </div>
    </>
  );
}

function desktopUpdateMessage({
  checking,
  manualChecked,
  preferences,
  update,
}: {
  checking: boolean;
  manualChecked: boolean;
  preferences: DesktopUpdatePreferences | null;
  update: DesktopUpdateState;
}): string {
  if (checking) return "正在检查更新…";
  switch (update.state) {
    case "checking":
      return "正在检查更新…";
    case "available":
      return `发现新版本 ${update.version}，可以开始下载。`;
    case "downloading":
      return `正在下载 ${update.version}（${update.progressPercent}%）。`;
    case "ready":
      return `${update.version} 已下载，返回主界面即可重启更新。`;
    case "confirming":
      return `${update.version} 正在等待安装确认。`;
    case "installing":
      return "正在安全停止任务并准备更新。";
    case "recovering":
      return "更新未能交接，正在恢复工作台。";
    case "handoffUnknown":
      return "更新交接结果尚未确认，工作台将保持受保护状态并受控退出。";
    case "failed":
      return update.recoveryRequired
        ? "更新未能完成，工作台仍处于受保护状态。请从侧栏重试恢复。"
        : "暂时无法检查更新，请确认网络后重新检查。";
    case "idle":
      return manualChecked
        ? "当前已是最新版本。"
        : preferences?.automaticChecks === false
          ? "自动检查已关闭，你仍可随时手动检查。"
          : "Cata 会在启动时和后台自动检查新版本。";
  }
}
