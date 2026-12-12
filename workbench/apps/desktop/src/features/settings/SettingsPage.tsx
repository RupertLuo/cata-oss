// Boundary: Workbench Renderer settings presentation and local UI preferences only.

import { ArrowLeft, RefreshCw, ShieldAlert, Volume2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type {
  DataHealthResource,
  LocalProfilesSnapshot,
  RuntimeDiagnosticResource,
  SettingsResource,
  SettingsUpdateRequest,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import type { DesktopUpdateState } from "../../state/desktop-update";
import type { DesktopUpdatePreferences } from "../../state/desktop-update";
import { hasShareInboxSupport } from "../../platform/share-inbox";
import { normalizeWorkbenchTheme } from "../../platform/workbench-theme";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystCheckbox } from "../../ui/components/form/CatalystCheckbox";
import { CatalystSwitch } from "../../ui/components/form/CatalystSwitch";
import { CatalystSelect } from "../../ui/components/select/CatalystSelect";
import { LoadingView } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { playApprovalSound, playCompletionSound } from "../common/alert-sounds";
import { useActionConfirmationPreference } from "./action-confirmation-preference";
import { DataHealthSettings } from "./DataHealthSettings";
import { DataMigrationSettings } from "./DataMigrationSettings";
import { LocalProfileSettings } from "./LocalProfileSettings";
import { StorageSettings } from "./StorageSettings";
import { DiagnosticExportSettings } from "./DiagnosticExportSettings";
import { DesktopUpdateSettings } from "./DesktopUpdateSettings";
import {
  readNotificationPreferences,
  writeNotificationPreferences,
  type SoundTrigger,
} from "./notification-preferences";
import { ThemePicker } from "./ThemePicker";
import { OPEN_SHARE_INBOX } from "../share-inbox/SharedFilesInbox";
import "./settings.css";

const LANGUAGE_OPTIONS = [
  { value: "zh-CN", label: "简体中文" },
  { value: "en-US", label: "English" },
];
const APPROVAL_OPTIONS = [
  { value: "untrusted", label: "不可信命令需审批" },
  { value: "onRequest", label: "按请求审批" },
  { value: "never", label: "不主动请求审批" },
];
// "总是" is the default: a sound's whole advantage over a system notification is that it still
// reaches you while you sit in front of the window waiting for a long run to land.
const SOUND_TRIGGER_OPTIONS = [
  { value: "always", label: "总是" },
  { value: "unfocused", label: "仅在窗口切走时" },
  { value: "off", label: "关闭" },
];
const SANDBOX_OPTIONS = [
  { value: "readOnly", label: "只读" },
  { value: "workspaceWrite", label: "工作区写入" },
  { value: "dangerFullAccess", label: "完整访问" },
];

export function SettingsPage({
  dataHealth = null,
  desktopUpdate,
  diagnostics,
  diagnosticsFailure = null,
  failure,
  onClose,
  onReadLocalProfiles,
  onRefreshDataHealth,
  onRefreshDiagnostics,
  onSelectLocalProfile,
  onCheckDesktopUpdate,
  onReadDesktopUpdatePreferences,
  onSaveDesktopUpdatePreferences,
  onSave,
  refreshingDataHealth = false,
  refreshingDiagnostics,
  saving,
  settings,
}: {
  dataHealth?: DataHealthResource | null;
  desktopUpdate?: DesktopUpdateState | null;
  diagnostics: RuntimeDiagnosticResource | null;
  diagnosticsFailure?: AppFailure | null;
  failure: AppFailure | null;
  onClose: () => void;
  onReadLocalProfiles?: () => Promise<LocalProfilesSnapshot>;
  onRefreshDataHealth?: () => unknown;
  onRefreshDiagnostics: () => unknown;
  onSelectLocalProfile?: (accountId: string | null) => Promise<LocalProfilesSnapshot>;
  onCheckDesktopUpdate?: () => unknown;
  onReadDesktopUpdatePreferences?: () => Promise<DesktopUpdatePreferences>;
  onSaveDesktopUpdatePreferences?: (
    preferences: DesktopUpdatePreferences,
  ) => Promise<DesktopUpdatePreferences>;
  onSave: (request: SettingsUpdateRequest) => unknown;
  refreshingDataHealth?: boolean;
  refreshingDiagnostics: boolean;
  saving: boolean;
  settings: SettingsResource | null;
}) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const {
    enabled: actionConfirmationEnabled,
    setEnabled: setActionConfirmationEnabled,
  } = useActionConfirmationPreference();
  const [draft, setDraft] = useState<SettingsResource | null>(settings);
  const [draftActionConfirmation, setDraftActionConfirmation] = useState(
    actionConfirmationEnabled,
  );
  const [savedNotifications, setSavedNotifications] = useState(readNotificationPreferences);
  const [draftNotifications, setDraftNotifications] = useState(savedNotifications);
  const [dangerConfirmed, setDangerConfirmed] = useState(false);
  useEffect(() => {
    setDraft(settings);
    setDangerConfirmed(false);
  }, [settings]);
  useEffect(() => {
    setDraftActionConfirmation(actionConfirmationEnabled);
  }, [actionConfirmationEnabled]);
  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);
  const coreSettingsChanged = useMemo(
    () => Boolean(draft && settings && JSON.stringify(draft) !== JSON.stringify(settings)),
    [draft, settings],
  );
  const localSettingsChanged = draftActionConfirmation !== actionConfirmationEnabled
    || draftNotifications.systemAlerts !== savedNotifications.systemAlerts
    || draftNotifications.completionSound !== savedNotifications.completionSound
    || draftNotifications.approvalSound !== savedNotifications.approvalSound;
  const changed = coreSettingsChanged || localSettingsChanged;
  const dangerous = draft?.permissions.sandbox === "dangerFullAccess";
  const requiresDangerConfirmation = Boolean(
    dangerous && settings?.permissions.sandbox !== "dangerFullAccess",
  );
  const canSave = Boolean(
    draft && settings && changed && !saving && (!requiresDangerConfirmation || dangerConfirmed),
  );

  return (
    <section
      aria-label="设置"
      className="settings-page"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <header className="settings-header">
        <button
          aria-label="关闭设置"
          className="utility-button"
          onClick={onClose}
          ref={closeButtonRef}
          type="button"
        >
          <ArrowLeft aria-hidden="true" size={17} />
        </button>
        <div>
          <h1>设置</h1>
          <p>Cata 桌面端偏好、权限与运行状态</p>
        </div>
      </header>

      {failure ? (
        <ErrorNotice compact context="设置操作失败" failure={failure} />
      ) : null}
      {!draft ? <LoadingView className="settings-loading" label="正在读取设置" variant="region" /> : (
        <div className="settings-sections">
          {hasShareInboxSupport() ? (
            <SettingsSection title="从微信转发到 Cata" description="在微信中合并转发聊天记录，选择「发给 Cata」。文件随 Cata 保存在本机，添加到任务后由你发送。">
              <button className="utility-button" type="button" onClick={() => window.dispatchEvent(new Event(OPEN_SHARE_INBOX))}>
                查看分享文件与启用说明
              </button>
            </SettingsSection>
          ) : null}
          <SettingsSection description="只保存非敏感的界面偏好。" title="外观与语言">
            <ThemePicker
              onChange={(theme) => setDraft({
                  ...draft,
                  appearance: { ...draft.appearance, theme },
                })}
              value={normalizeWorkbenchTheme(draft.appearance.theme)}
            />
            <label>
              <span>语言</span>
              <CatalystSelect
                ariaLabel="语言"
                onValueChange={(value) => setDraft({
                  ...draft,
                  appearance: {
                    ...draft.appearance,
                    language: value as SettingsResource["appearance"]["language"],
                  },
                })}
                options={LANGUAGE_OPTIONS}
                value={draft.appearance.language}
              />
            </label>
          </SettingsSection>

          <SettingsSection description="关闭后，推理仍由 Cata 安全传输，但不会进入页面 DOM。" title="隐私">
            <label className="settings-check-row">
              <CatalystSwitch.Root
                checked={draft.privacy.showReasoning}
                onCheckedChange={(checked) => setDraft({
                  ...draft,
                  privacy: { showReasoning: checked },
                })}
              >
                <CatalystSwitch.Thumb />
              </CatalystSwitch.Root>
              <span>显示推理过程</span>
            </label>
          </SettingsSection>

          <SettingsSection description="这些默认值只用于新建对话，不会改变现有任务。" title="权限">
            <label>
              <span>默认审批策略</span>
              <CatalystSelect
                ariaLabel="默认审批策略"
                onValueChange={(value) => setDraft({
                  ...draft,
                  permissions: {
                    ...draft.permissions,
                    approvalPolicy: value as SettingsResource["permissions"]["approvalPolicy"],
                  },
                })}
                options={APPROVAL_OPTIONS}
                value={draft.permissions.approvalPolicy}
              />
            </label>
            <label>
              <span>默认权限范围</span>
              <CatalystSelect
                ariaLabel="默认权限范围"
                onValueChange={(value) => {
                  const sandbox = value as SettingsResource["permissions"]["sandbox"];
                  setDraft({ ...draft, permissions: { ...draft.permissions, sandbox } });
                  setDangerConfirmed(false);
                }}
                options={SANDBOX_OPTIONS}
                value={draft.permissions.sandbox}
              />
            </label>
            {requiresDangerConfirmation ? (
              <label className="settings-danger-confirm">
                <ShieldAlert aria-hidden="true" size={17} />
                <CatalystCheckbox.Root
                  checked={dangerConfirmed}
                  onCheckedChange={setDangerConfirmed}
                >
                  <CatalystCheckbox.Indicator />
                </CatalystCheckbox.Root>
                <span>我了解完整访问权限的风险</span>
              </label>
            ) : null}
          </SettingsSection>

          <SettingsSection
            description="Agent 交还控制权时，用哪些方式提醒你。只保存在这台设备上。"
            title="通知"
          >
            <label className="settings-check-row">
              <CatalystSwitch.Root
                checked={draftNotifications.systemAlerts}
                onCheckedChange={(systemAlerts) => setDraftNotifications({
                  ...draftNotifications,
                  systemAlerts,
                })}
              >
                <CatalystSwitch.Thumb />
              </CatalystSwitch.Root>
              <span>系统通知（仅在窗口切走时）</span>
            </label>
            <SoundSettingRow
              label="回复完成提示音"
              onChange={(completionSound) => setDraftNotifications({
                ...draftNotifications,
                completionSound,
              })}
              onPreview={playCompletionSound}
              value={draftNotifications.completionSound}
            />
            <SoundSettingRow
              label="需要审批提示音"
              onChange={(approvalSound) => setDraftNotifications({
                ...draftNotifications,
                approvalSound,
              })}
              onPreview={playApprovalSound}
              value={draftNotifications.approvalSound}
            />
          </SettingsSection>

          <SettingsSection
            description="控制侧栏中的置顶、取消置顶、归档和回滚操作是否需要先确认。"
            title="操作确认"
          >
            <label className="settings-check-row">
              <CatalystSwitch.Root
                checked={draftActionConfirmation}
                onCheckedChange={setDraftActionConfirmation}
              >
                <CatalystSwitch.Thumb />
              </CatalystSwitch.Root>
              <span>操作前确认</span>
            </label>
          </SettingsSection>

          <SettingsSection description="查看运行状态，或保存诊断材料用于排查问题。" title="运行状态与问题排查">
            <div className="settings-runtime-row">
              {diagnosticsFailure ? (
                <ErrorNotice
                  compact
                  context="运行状态刷新失败"
                  failure={diagnosticsFailure}
                />
              ) : null}
              <button
                aria-label="刷新运行状态"
                className="secondary-button"
                disabled={refreshingDiagnostics}
                onClick={() => {
                  void runSettingsAction(onRefreshDiagnostics);
                }}
                type="button"
              >
                <RefreshCw aria-hidden="true" size={15} />
                {refreshingDiagnostics ? "正在刷新…" : "刷新运行状态"}
              </button>
              {diagnostics ? (
                <details className="settings-runtime-summary">
                  <summary>查看技术状态</summary>
                  <strong>{diagnostics.runtime}</strong>
                  <span>{diagnostics.platform} · {diagnostics.architecture}</span>
                  <span>Local API {diagnostics.apiVersion} · 私有协议 {diagnostics.privateProtocolVersion}</span>
                  <ul>
                    {diagnostics.checks.map((check) => (
                      <li data-status={check.status} key={check.id}>{check.code}</li>
                    ))}
                  </ul>
                </details>
              ) : <span className="settings-muted">尚未读取运行状态</span>}
              <DiagnosticExportSettings />
            </div>
          </SettingsSection>

          <LocalProfileSettings
            onReadLocalProfiles={onReadLocalProfiles}
            onSelectLocalProfile={onSelectLocalProfile}
          />
          <DataMigrationSettings />
          <StorageSettings />
          <DataHealthSettings
            dataHealth={dataHealth}
            onRefresh={onRefreshDataHealth ?? (() => {})}
            refreshing={refreshingDataHealth}
          />
        </div>
      )}

      <footer className="settings-footer">
        <button
          aria-label="保存设置"
          className="primary-button settings-primary-button"
          disabled={!canSave}
          onClick={() => {
            if (!draft || !settings) return;
            void runSettingsAction(async () => {
              if (coreSettingsChanged) {
                await onSave({
                  expectedRevision: settings.revision,
                  appearance: draft.appearance,
                  privacy: draft.privacy,
                  permissions: draft.permissions,
                  confirmDangerousAccess: requiresDangerConfirmation && dangerConfirmed,
                });
              }
              if (localSettingsChanged) {
                setActionConfirmationEnabled(draftActionConfirmation);
                writeNotificationPreferences(draftNotifications);
                setSavedNotifications(draftNotifications);
              }
            });
          }}
          type="button"
        >
          {saving ? "正在保存…" : "保存设置"}
        </button>
      </footer>
    </section>
  );
}

export async function runSettingsAction(action: () => unknown): Promise<void> {
  try {
    await action();
  } catch (error) {
    recordFailure("settings.action", error);
  }
}

/** One sound: when it may play, plus a preview so the choice can be heard before saving. */
function SoundSettingRow({
  label,
  onChange,
  onPreview,
  value,
}: {
  label: string;
  onChange: (trigger: SoundTrigger) => void;
  onPreview: () => void;
  value: SoundTrigger;
}) {
  return (
    <div className="settings-sound-row">
      <label>
        <span>{label}</span>
        <CatalystSelect
          ariaLabel={label}
          onValueChange={(next) => onChange(next as SoundTrigger)}
          options={SOUND_TRIGGER_OPTIONS}
          value={value}
        />
      </label>
      <button
        aria-label={`试听${label}`}
        className="secondary-button settings-sound-preview"
        disabled={value === "off"}
        onClick={onPreview}
        type="button"
      >
        <Volume2 aria-hidden="true" size={15} />试听
      </button>
    </div>
  );
}

function SettingsSection({
  children,
  description,
  title,
}: {
  children: React.ReactNode;
  description: string;
  title: string;
}) {
  return (
    <section className="settings-section">
      <header><h2>{title}</h2><p>{description}</p></header>
      <div className="settings-fields">{children}</div>
    </section>
  );
}
