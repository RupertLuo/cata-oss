import { X } from "lucide-react";
import { useRef } from "react";

import type { AppFailure } from "../../local-backend/app-failure";
import type { AutomationDraft } from "../../local-backend/contracts";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { CatalystField } from "../../ui/components/form/CatalystField";
import { CatalystInput } from "../../ui/components/form/CatalystInput";
import { CatalystNumberField } from "../../ui/components/form/CatalystNumberField";
import { CatalystTextarea } from "../../ui/components/form/CatalystTextarea";
import { CatalystSelect } from "../../ui/components/select/CatalystSelect";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { recordFailureHandler } from "../../platform/error-diagnostics";

const PERMISSION_OPTIONS = [
  { value: ":read-only", label: "只读（推荐）" },
  { value: ":workspace", label: "工作区写入" },
];
const SCHEDULE_OPTIONS = [
  { value: "once", label: "单次" },
  { value: "cron", label: "Cron" },
];
const OVERLAP_OPTIONS = [
  { value: "skip", label: "跳过" },
  { value: "queue", label: "排队" },
];
const FAILURE_OPTIONS = [
  { value: "stop", label: "停止" },
  { value: "retry", label: "安全重试" },
];

export function AutomationEditor({
  draft,
  failure,
  mode,
  onCancel,
  onChange,
  onSubmit,
  saving,
}: {
  draft: AutomationDraft;
  failure: AppFailure | null;
  mode: "create" | "edit";
  onCancel: () => void;
  onChange: (draft: AutomationDraft) => void;
  onSubmit: (draft: AutomationDraft) => Promise<unknown> | unknown;
  saving: boolean;
}) {
  const nameRef = useRef<HTMLInputElement>(null);

  const set = <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) => {
    onChange({ ...draft, [key]: value });
  };
  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open && !saving) onCancel();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="automation-dialog-backdrop">
          <CatalystDialog.Popup className="automation-dialog" initialFocus={nameRef}>
            <header>
              <div>
                <CatalystDialog.Title>
                  {mode === "create" ? "新建自动化" : "编辑自动化"}
                </CatalystDialog.Title>
                <CatalystDialog.Description>
                  运行时只会创建原生 Cata 对话和任务。
                </CatalystDialog.Description>
              </div>
              <button aria-label="关闭编辑器" disabled={saving} onClick={onCancel} type="button">
                <X aria-hidden="true" size={17} />
              </button>
            </header>
            <form
          onSubmit={(event) => {
            event.preventDefault();
            void (async () => onSubmit(draft))().catch(recordFailureHandler("automation.editor.submit"));
          }}
        >
          {/* TODO(automation-launch): Provider and 模型 are free text, so they bypass the
              catalog that gates the ordinary model picker — a typed-in reserved model
              (PPT Pro's) persists into the automation store and replays on every trigger
              without touching this form again. The command port rejects it today; before
              automations open to users, make both fields catalog-backed pickers driven by
              selectReadyModels so unusable values cannot be saved in the first place. */}
          <div className="automation-form-grid">
            <CatalystField.Root render={<label />}>
              名称
              <CatalystInput onValueChange={(value) => set("name", value)} ref={nameRef} required value={draft.name} />
            </CatalystField.Root>
            <CatalystField.Root render={<label />}>
              工作目录
              <CatalystInput onValueChange={(value) => set("workspace", value)} required value={draft.workspace} />
            </CatalystField.Root>
            <CatalystField.Root className="is-wide" render={<label />}>
              任务说明
              <CatalystTextarea onChange={(event) => set("prompt", event.currentTarget.value)} required rows={5} value={draft.prompt} />
            </CatalystField.Root>
            <CatalystField.Root render={<label />}>
              Provider
              <CatalystInput onValueChange={(providerId) => set("model", { ...draft.model, providerId })} required value={draft.model.providerId} />
            </CatalystField.Root>
            <CatalystField.Root render={<label />}>
              模型
              <CatalystInput onValueChange={(modelId) => set("model", { ...draft.model, modelId })} required value={draft.model.modelId} />
            </CatalystField.Root>
            <label>权限 Profile<CatalystSelect ariaLabel="权限 Profile" onValueChange={(value) => set("permissionProfileId", value)} options={PERMISSION_OPTIONS} value={draft.permissionProfileId} /></label>
            <CatalystField.Root render={<label />}>
              超时（秒）
              <CatalystNumberField.Root
                min={1}
                onValueChange={(value) => {
                  if (value !== null) set("timeoutSeconds", value);
                }}
                value={draft.timeoutSeconds}
              >
                <CatalystNumberField.Input required />
              </CatalystNumberField.Root>
            </CatalystField.Root>
            <CatalystField.Root render={<label />}>
              私有 Skills
              <CatalystInput onValueChange={(value) => set("privateSkills", splitList(value))} placeholder="以逗号分隔" value={draft.privateSkills.join(", ")} />
            </CatalystField.Root>
            <label>计划类型<CatalystSelect ariaLabel="计划类型" onValueChange={(value) => set("schedule", value === "once" ? { kind: "once", at: new Date(Date.now() + 3_600_000).toISOString() } : { kind: "cron", expression: "0 8 * * *", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" })} options={SCHEDULE_OPTIONS} value={draft.schedule.kind} /></label>
            {draft.schedule.kind === "once" ? (
              <CatalystField.Root render={<label />}>
                执行时间
                <CatalystInput onValueChange={(at) => set("schedule", { kind: "once", at })} required value={draft.schedule.at} />
              </CatalystField.Root>
            ) : (
              <>
                <CatalystField.Root render={<label />}>
                  Cron 表达式
                  <CatalystInput onValueChange={(expression) => set("schedule", { kind: "cron", expression, timezone: draft.schedule.kind === "cron" ? draft.schedule.timezone : "UTC" })} required value={draft.schedule.expression} />
                </CatalystField.Root>
                <CatalystField.Root render={<label />}>
                  时区
                  <CatalystInput onValueChange={(timezone) => set("schedule", { kind: "cron", expression: draft.schedule.kind === "cron" ? draft.schedule.expression : "0 8 * * *", timezone })} required value={draft.schedule.timezone} />
                </CatalystField.Root>
              </>
            )}
            <label>重叠策略<CatalystSelect ariaLabel="重叠策略" onValueChange={(value) => { const overlapPolicy = value as AutomationDraft["overlapPolicy"]; onChange({ ...draft, overlapPolicy, maxConcurrency: overlapPolicy === "skip" ? 1 : draft.maxConcurrency }); }} options={OVERLAP_OPTIONS} value={draft.overlapPolicy} /></label>
            <CatalystField.Root render={<label />}>
              最大并发
              <CatalystNumberField.Root
                disabled={draft.overlapPolicy === "skip"}
                max={8}
                min={1}
                onValueChange={(value) => {
                  if (value !== null) set("maxConcurrency", value);
                }}
                value={draft.maxConcurrency}
              >
                <CatalystNumberField.Input required />
              </CatalystNumberField.Root>
            </CatalystField.Root>
            <label>失败策略<CatalystSelect ariaLabel="失败策略" onValueChange={(value) => set("failurePolicy", value === "stop" ? { kind: "stop" } : { kind: "retry", maxAttempts: 2, backoffSeconds: 30 })} options={FAILURE_OPTIONS} value={draft.failurePolicy.kind} /></label>
            {draft.failurePolicy.kind === "retry" ? (
              <>
                <p>仅在确认尚未执行且错误可恢复时自动重试。已开始执行或结果未知时，请核验原对话。</p>
                <CatalystField.Root render={<label />}>
                  最多尝试
                  <CatalystNumberField.Root
                    max={10}
                    min={1}
                    onValueChange={(value) => {
                      if (value !== null) {
                        set("failurePolicy", {
                          kind: "retry",
                          maxAttempts: value,
                          backoffSeconds: draft.failurePolicy.kind === "retry" ? draft.failurePolicy.backoffSeconds : 30,
                        });
                      }
                    }}
                    value={draft.failurePolicy.maxAttempts}
                  >
                    <CatalystNumberField.Input required />
                  </CatalystNumberField.Root>
                </CatalystField.Root>
                <CatalystField.Root render={<label />}>
                  退避秒数
                  <CatalystNumberField.Root
                    max={86400}
                    min={1}
                    onValueChange={(value) => {
                      if (value !== null) {
                        set("failurePolicy", {
                          kind: "retry",
                          maxAttempts: draft.failurePolicy.kind === "retry" ? draft.failurePolicy.maxAttempts : 2,
                          backoffSeconds: value,
                        });
                      }
                    }}
                    value={draft.failurePolicy.backoffSeconds}
                  >
                    <CatalystNumberField.Input required />
                  </CatalystNumberField.Root>
                </CatalystField.Root>
              </>
            ) : null}
          </div>
          {failure ? (
            <ErrorNotice compact context="自动化操作失败" failure={failure} />
          ) : null}
          <footer>
            <button disabled={saving} onClick={onCancel} type="button">取消</button>
            <button className="primary-button" disabled={saving} type="submit">
              {saving ? "正在保存…" : mode === "create" ? "创建" : "保存"}
            </button>
          </footer>
            </form>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}

function splitList(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}
