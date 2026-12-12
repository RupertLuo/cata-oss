// Presentation of open-source local profile discovery and switching for existing history compatibility.
import { RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import { toAppFailure } from "../../local-backend/app-failure";
import type {
  LocalProfileEntry,
  LocalProfilesSnapshot,
} from "../../local-backend/contracts";
import { dataRoot } from "../../platform/data-migration";
import { CatalystSelect } from "../../ui/components/select/CatalystSelect";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

const AUTO_PROFILE_VALUE = "__auto__";
const LOCAL_PROFILE_FALLBACK_FAILURE: AppFailure = {
  status: null,
  code: "local_profile_request_failed",
  message: "无法读取或保存本地历史档案设置。",
  action: "请稍后重试或重新打开设置页。",
  retryable: true,
  diagnostic: null,
};

function formatProfileCounts(entry: LocalProfileEntry): string {
  const parts: string[] = [];
  if (entry.threadCount > 0) parts.push(`${entry.threadCount} 对话`);
  if (entry.projectCount > 0) parts.push(`${entry.projectCount} 项目`);
  if (entry.meetingCount > 0) parts.push(`${entry.meetingCount} 会议`);
  if (entry.todoCount > 0) parts.push(`${entry.todoCount} 待办`);
  if (entry.artifactCount > 0) parts.push(`${entry.artifactCount} 产物`);
  return parts.length > 0 ? parts.join(" · ") : "暂无历史数据";
}

function formatProfileOptionLabel(entry: LocalProfileEntry): string {
  const base = entry.isDefaultLocal ? "local（默认本地档案）" : entry.accountId;
  const counts = formatProfileCounts(entry);
  return `${base} — ${counts}`;
}

export function LocalProfileSettings({
  onReadLocalProfiles,
  onSelectLocalProfile,
}: {
  onReadLocalProfiles?: () => Promise<LocalProfilesSnapshot>;
  onSelectLocalProfile?: (accountId: string | null) => Promise<LocalProfilesSnapshot>;
}) {
  const [snapshot, setSnapshot] = useState<LocalProfilesSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);

  const refresh = useCallback(async () => {
    if (!onReadLocalProfiles) return;
    setLoading(true);
    setFailure(null);
    try {
      const next = await onReadLocalProfiles();
      setSnapshot(next);
    } catch (error) {
      setFailure(toAppFailure(error, LOCAL_PROFILE_FALLBACK_FAILURE));
    } finally {
      setLoading(false);
    }
  }, [onReadLocalProfiles]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const activeEntry = useMemo(
    () =>
      snapshot?.profiles.find(
        (entry) => entry.accountId === snapshot.activeAccountId,
      ) ?? null,
    [snapshot],
  );

  const selectOptions = useMemo(() => {
    if (!snapshot) return [];
    return [
      { value: AUTO_PROFILE_VALUE, label: "自动识别主档案（推荐）" },
      ...snapshot.profiles.map((entry) => ({
        value: entry.accountId,
        label: formatProfileOptionLabel(entry),
      })),
    ];
  }, [snapshot]);

  if (!onReadLocalProfiles || !onSelectLocalProfile) {
    return null;
  }

  const selectedValue = snapshot?.configuredAccountId ?? AUTO_PROFILE_VALUE;
  const canRelaunch = Boolean(window.catalystDesktop?.dataRoot?.relaunch);

  const handleSelect = async (value: string) => {
    setSaving(true);
    setFailure(null);
    try {
      const next = await onSelectLocalProfile(
        value === AUTO_PROFILE_VALUE ? null : value,
      );
      setSnapshot(next);
    } catch (error) {
      setFailure(toAppFailure(error, LOCAL_PROFILE_FALLBACK_FAILURE));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="settings-section">
      <header>
        <h2>本地历史档案</h2>
        <p>
          开源版免登录即可直接读取本机已有的对话、项目、会议、PPT Pro 与待办数据，不修改或迁移原历史数据库。
        </p>
      </header>
      <div className="settings-fields">
        {failure ? (
          <ErrorNotice compact context="读取或切换本地历史档案失败" failure={failure} />
        ) : null}

        <div className="settings-runtime-summary">
          <span>当前已加载档案</span>
          <strong style={{ wordBreak: "break-all" }}>
            {snapshot
              ? snapshot.activeAccountId === "local"
                ? "local（默认本地档案）"
                : snapshot.activeAccountId
              : loading
                ? "读取中…"
                : "未加载"}
          </strong>
          {snapshot ? (
            <span className="settings-muted">
              {snapshot.selectionMode === "manual" ? "手动指定" : "自动识别"}
              {activeEntry ? ` · ${formatProfileCounts(activeEntry)}` : ""}
            </span>
          ) : null}
        </div>

        {snapshot && selectOptions.length > 0 ? (
          <label>
            <span>启动加载档案</span>
            <CatalystSelect
              ariaLabel="启动加载档案"
              disabled={saving || loading}
              onValueChange={(value) => {
                void handleSelect(value);
              }}
              options={selectOptions}
              value={selectedValue}
            />
          </label>
        ) : null}

        {snapshot?.restartRequired ? (
          <div
            className="settings-runtime-row"
            role="status"
            style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}
          >
            <span>
              已保存选择，重启后将加载档案「{snapshot.effectiveNextAccountId}」。
            </span>
            {canRelaunch ? (
              <button
                className="primary-button"
                onClick={() => {
                  void dataRoot.relaunch();
                }}
                type="button"
              >
                <RotateCcw aria-hidden="true" size={15} />
                立即重启生效
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="settings-runtime-row" style={{ flexDirection: "row", gap: 8 }}>
          <button
            className="secondary-button"
            disabled={loading || saving}
            onClick={() => {
              void refresh();
            }}
            type="button"
          >
            <RefreshCw aria-hidden="true" size={15} />
            {loading ? "正在扫描…" : "重新扫描本地档案"}
          </button>
        </div>
      </div>
    </section>
  );
}
