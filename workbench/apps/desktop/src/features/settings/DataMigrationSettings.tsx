// Presentation of host-owned data location and migration operations.
import { AlertTriangle, FolderInput, HardDriveDownload, Trash2 } from "lucide-react";
import { formatBytes, hasDataMigrationSupport } from "../../platform/data-migration";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { useDataMigrationSettings } from "./useDataMigrationSettings";

export function DataMigrationSettings() {
  return hasDataMigrationSupport() ? <SupportedDataMigrationSettings /> : null;
}

function SupportedDataMigrationSettings() {
  const { info, detect, busy, notice, failure, restartRequired, runResult, progress, deletion, rootTransfer, legacy, chat, canMigrate, reclaimSafe, isManagedRoot, changeLocation, restoreDefault, runMigration, requestDelete, confirmDelete, cancelDelete, relaunch } = useDataMigrationSettings();
  return (
    <>
      <section className="settings-section">
        <header>
          <h2>数据目录</h2>
          <p>自定义 Cata 用户数据的存放位置。更改后需要重启应用。</p>
        </header>
        <div className="settings-fields">
          <div className="settings-runtime-summary">
            <span>当前位置</span>
            <strong style={{ wordBreak: "break-all" }}>{info?.root ?? "读取中…"}</strong>
            <span className="settings-muted">
              {info?.isCustom ? "自定义位置" : "默认位置"}
              {info?.source ? ` · ${info.source}` : ""}
            </span>
          </div>
          {!isManagedRoot && info?.warning?.kind === "pointer-unresolved" ? (
            <div className="settings-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} /> 配置的数据目录
              「{info.warning.target}」当前不可用（可能被移动或所在磁盘未连接）。Cata 不会加载
              默认空业务目录；请重新连接原位置或通过恢复流程重新定位。
            </div>
          ) : !isManagedRoot && info?.warning?.kind === "pointer-unreadable" ? (
            <div className="settings-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} /> 已配置的数据目录记录无法读取。
              Cata 已停止加载业务数据；请恢复该记录或通过数据恢复流程重新定位原目录。
            </div>
          ) : !isManagedRoot && info?.warning?.kind === "default-root-unavailable" ? (
            <div className="settings-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} /> 默认数据目录不安全或无法读取。
              Cata 已停止加载业务数据；请修复目录权限或恢复原目录后重试。
            </div>
          ) : null}
          {!isManagedRoot && (info?.relocation?.status === "failed" || info?.relocation?.status === "blocked") ? (
            <div className="settings-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} /> 数据目录迁移未完成，Cata 仍使用原目录，
              源数据和原位置记录均已保留。请修复目标冲突或存储设备后重试。
            </div>
          ) : !isManagedRoot && info?.relocation?.status === "pending" ? (
            <div className="settings-muted" role="status">
              数据目录迁移已安排，将在下次启动且业务 writer 尚未启动时执行。
            </div>
          ) : null}
          {!isManagedRoot ? <div className="settings-runtime-row" style={{ flexDirection: "row", gap: 8 }}>
            <button
              className="secondary-button"
              disabled={busy != null}
              onClick={changeLocation}
              type="button"
            >
              <FolderInput aria-hidden="true" size={15} />
              {busy === "change-location" ? "处理中…" : "更改位置并迁移数据"}
            </button>
            {info?.isCustom ? (
              <button
                className="utility-button"
                disabled={busy != null}
                onClick={restoreDefault}
                type="button"
              >
                {busy === "restore-default" ? "处理中…" : "恢复默认位置"}
              </button>
            ) : null}
          </div> : null}
          {rootTransfer?.state === "running" ? (
            <div className="settings-runtime-summary settings-data-root-progress" role="status">
              <strong>{rootTransfer.step}</strong>
              <div
                aria-label="个人数据迁移进度"
                className="settings-indeterminate-progress"
                role="progressbar"
              >
                <span />
              </div>
              <span style={{ wordBreak: "break-all" }}>目标位置：{rootTransfer.target}</span>
              <span>迁移期间请勿关闭 Cata 或断开目标磁盘。</span>
            </div>
          ) : null}
          {rootTransfer?.state === "scheduled" ? (
            <div className="settings-runtime-summary settings-data-root-complete" role="status">
              <strong>个人数据迁移已安排</strong>
              <span style={{ wordBreak: "break-all" }}>{rootTransfer.root}</span>
              <span>重启后会在 Chromium、本地后端和其他 writer 启动前迁移；验证失败时继续使用原目录。</span>
              <button className="primary-button" onClick={relaunch} type="button">
                立即重启
              </button>
            </div>
          ) : null}
        </div>
      </section>

      {!isManagedRoot ? <section className="settings-section">
        <header>
          <h2>从旧版 Catalyst 迁移</h2>
          <p>把旧版的聊天记录与文件迁移到新版数据目录。迁移期间会临时停止后台服务。</p>
        </header>
        <div className="settings-fields">
          {!legacy?.exists ? (
            <span className="settings-muted">未检测到旧版数据目录。</span>
          ) : detect?.alreadyMigrated ? (
            <span className="settings-muted">该旧版数据已迁移完成。</span>
          ) : (
            <div className="settings-runtime-summary">
              <span>检测到旧版数据</span>
              {chat ? (
                <strong>
                  {chat.sessions} 个会话 · {chat.messages} 条消息
                </strong>
              ) : (
                <strong>包含可迁移的文件</strong>
              )}
              <span className="settings-muted" style={{ wordBreak: "break-all" }}>{legacy.root}</span>
            </div>
          )}

          {progress ? <span className="settings-muted" role="status">进度：{progress}</span> : null}

          {runResult?.status === "completed" && runResult.result ? (
            <div className="settings-runtime-summary">
              <strong>迁移完成</strong>
              <span className="settings-muted">
                聊天可见 +{runResult.result.chat?.updated ?? 0}
                {runResult.result.chat && runResult.result.chat.missing > 0
                  ? ` · ${runResult.result.chat.missing} 个待重建`
                  : ""}
              </span>
            </div>
          ) : null}
          {(runResult?.status === "incomplete-import"
            || runResult?.status === "incomplete-relocation") && runResult.result ? (
            <div className="settings-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} /> 迁移未完成，源数据已保留。
              {(runResult.result.targetConflicts ?? []).length
                ? ` 目标冲突：${runResult.result.targetConflicts.join("、")}。`
                : ""}
              {(runResult.result.unmigratedItems ?? []).length
                ? ` 未迁移：${runResult.result.unmigratedItems.join("、")}。`
                : ""}
              {(runResult.report.preservedNewFormatPresent ?? []).length
                ? ` Chromium 数据域仍由运行中的旧版 profile 保留：${runResult.report.preservedNewFormatPresent.join("、")}。这些数据未复制，后续重试前请保留原目录。`
                : ""}
            </div>
          ) : null}

          <div className="settings-migration-actions">
            <button
              className="primary-button settings-primary-button"
              disabled={busy != null || !canMigrate}
              onClick={runMigration}
              type="button"
            >
              <HardDriveDownload aria-hidden="true" size={15} />
              {busy === "run" ? "正在迁移…" : "开始迁移"}
            </button>
            {reclaimSafe && legacy?.exists ? (
              <button
                className="primary-button"
                disabled={busy != null}
                onClick={requestDelete}
                type="button"
              >
                <Trash2 aria-hidden="true" size={15} /> 隔离旧数据…
              </button>
            ) : null}
          </div>

          {deletion ? (
            <div className="settings-danger-confirm" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
              <div>
                <AlertTriangle aria-hidden="true" size={15} /> 将旧数据目录移动到可恢复隔离区，
                不会永久删除，也不会立即释放约 {formatBytes(deletion.bytes)}；后续需人工确认清理。
              </div>
              {deletion.retired.length ? (
                <div className="settings-muted">
                  以下已退役 IB-Tools 残留也会一并移动到隔离区：{deletion.retired.join("、")}
                </div>
              ) : null}
              <div className="settings-runtime-row" style={{ flexDirection: "row", gap: 8 }}>
                <button className="secondary-button" disabled={busy != null} onClick={confirmDelete} type="button">
                  {busy === "delete" ? "正在隔离…" : "确认隔离"}
                </button>
                <button className="utility-button" disabled={busy != null} onClick={cancelDelete} type="button">
                  取消
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </section> : null}

      {restartRequired && rootTransfer?.state !== "scheduled" ? (
        <section className="settings-section">
          <div className="settings-fields">
            <div className="settings-runtime-row" style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <span>更改将在重启后生效。</span>
              <button className="primary-button" onClick={relaunch} type="button">
                立即重启
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {notice ? (
        <div className={notice.kind === "error" ? "settings-error" : "settings-muted"} role="status">
          {notice.text}
        </div>
      ) : null}
      {failure ? <ErrorNotice compact context="数据目录操作失败" failure={failure} /> : null}
    </>
  );
}
