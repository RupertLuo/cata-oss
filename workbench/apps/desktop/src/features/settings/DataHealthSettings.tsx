// Boundary: Data Health panel — shows database status, quarantine counts, and backup location.

import { Database, HardDrive, ShieldCheck } from "lucide-react";
import { useState } from "react";

import type {
  DataHealthResource,
  DatabaseHealthEntry,
} from "../../local-backend/contracts/data-health";
import { dataRecovery } from "../../platform/data-migration";
import { hasStorageSupport, storage } from "../../platform/storage";
import { recordFailure, recordStructuredFailure } from "../../platform/error-diagnostics";
import { normalizeAppFailure, toAppFailure, type AppFailure } from "../../presentation/customer-error";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

export interface DataHealthSettingsProps {
  dataHealth: DataHealthResource | null;
  onRefresh: () => void;
  refreshing?: boolean;
}

const DOMAIN_LABELS: Record<string, string> = {
  automations: "自动化", meeting: "会议", settings: "设置", todos: "待办",
  transferStation: "中转站", "account-owner-registry": "数据归属",
  wechat: "公众号订阅", rss: "行业 RSS", home: "首页",
  "broker-reports": "研报", "model-usage": "模型用量记录",
};
const UPGRADE_BLOCKED_PREFIX = "数据升级已停止：";
const RECOVERY_DOMAINS = new Set(["automations", "meeting", "settings", "todos", "transferStation"]);

export function DataHealthSettings({
  dataHealth,
  onRefresh,
  refreshing = false,
}: DataHealthSettingsProps) {
  const [recoveringDomain, setRecoveringDomain] = useState<string | null>(null);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  if (!dataHealth) return null;

  const recover = async (domain: string) => {
    setRecoveringDomain(domain);
    setFailure(null);
    try {
      const result = await dataRecovery.recover(domain);
      if (result.status === "failed") {
        const normalized = normalizeAppFailure(result);
        setFailure(normalized);
        if (!result.diagnosticRecorded) {
          recordStructuredFailure(`settings.data-recovery.${domain}`, normalized);
        }
      }
    } catch (error) {
      recordFailure(`settings.data-recovery.${domain}`, error);
      setFailure(toAppFailure(error, {
        code: "data_recovery_failed",
        message: "恢复操作未完成。",
        action: null,
        status: null,
        retryable: null,
        diagnostic: null,
      }));
    } finally {
      setRecoveringDomain(null);
    }
  };

  const revealRetainedData = async () => {
    setFailure(null);
    try {
      const result = await storage.reveal("retained-data");
      if (result.status === "failed") setFailure(normalizeAppFailure(result));
    } catch (error) {
      recordFailure("settings.data-recovery.reveal", error);
      setFailure(toAppFailure(error, {
        code: "storage_reveal_failed", message: "暂时无法打开保留文件夹。",
        action: "请使用本页的排查入口获取帮助，勿自行清理旧数据。",
        status: null, retryable: null, diagnostic: null,
      }));
    }
  };

  return (
    <section className="settings-section">
      <header>
        <h2><ShieldCheck size={16} /> 数据健康</h2>
        <p>查看受影响的功能，以及旧内容是否已恢复。</p>
      </header>
      <div className="settings-fields">
        {failure ? <ErrorNotice context="数据恢复" failure={failure} /> : null}
        <DatabaseList
          databases={dataHealth.databases}
          onRecover={(domain) => void recover(domain)}
          recoveringDomain={recoveringDomain}
        />
        {dataHealth.databases.some((db) => db.status !== "ready") ? (
          <p className="settings-muted">
            需要找回旧内容时，请使用本页上方的“让本机 AI 助手排查”或“联系技术支持”。无需自行打开或修改数据库文件。
          </p>
        ) : null}
        {hasStorageSupport() && dataHealth.databases.some((db) => db.status === "rebuilt"
          || db.reason?.startsWith("重建失败，原数据已完整保留在 ")) ? (
          <button className="secondary-button" type="button" onClick={() => void revealRetainedData()}>
            查看保留文件夹
          </button>
        ) : null}
        {dataHealth.quarantine && dataHealth.quarantine.length > 0 && (
          <QuarantineNotice entries={dataHealth.quarantine} />
        )}
        {dataHealth.backupLocation && (
          <details className="settings-runtime-row">
            <summary>查看升级前备份详情</summary>
            <HardDrive size={14} />
            <p>这些快照用于升级失败后的排查与恢复；快照存在不代表旧内容已经恢复。</p>
            <span className="settings-muted">备份位置：{dataHealth.backupLocation}</span>
          </details>
        )}
        <button
          className="secondary-button"
          onClick={onRefresh}
          disabled={refreshing}
          type="button"
        >
          {refreshing ? "刷新中…" : "刷新"}
        </button>
      </div>
    </section>
  );
}

function DatabaseList({
  databases,
  onRecover,
  recoveringDomain,
}: {
  databases: DatabaseHealthEntry[];
  onRecover(domain: string): void;
  recoveringDomain: string | null;
}) {
  if (databases.length === 0) {
    return <p className="settings-muted">暂无数据库状态信息。</p>;
  }
  return (
    <div className="settings-runtime-summary">
      {databases.map((db) => (
        <div key={db.domain} className="settings-runtime-row">
          <Database size={14} />
          <span>{DOMAIN_LABELS[db.domain] ?? db.domain}</span>
          <StatusBadge status={db.status} upgradeBlocked={db.reason?.startsWith(UPGRADE_BLOCKED_PREFIX)} />
          <DatabaseStatusReason database={db} />
          {db.status === "unavailable" && RECOVERY_DOMAINS.has(db.domain)
            && !db.reason?.startsWith(UPGRADE_BLOCKED_PREFIX) ? (
            <button
              className="secondary-button"
              disabled={recoveringDomain !== null}
              onClick={() => onRecover(db.domain)}
              type="button"
            >
              {recoveringDomain === db.domain ? "处理中…" : "查看并恢复"}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function DatabaseStatusReason({ database }: { database: DatabaseHealthEntry }) {
  const blocked = database.reason?.startsWith(UPGRADE_BLOCKED_PREFIX);
  const summary = blocked
    ? "此模块的数据升级已停止，原数据已保留。请先排查兼容性或备份问题，不要重建空白模块。"
    : database.status === "rebuilt"
      ? "模块曾通过重建恢复功能，重建时使用空白数据；保留的旧内容需单独找回。"
      : database.status === "unavailable"
        ? "此模块暂不可用，旧数据已保留。其他功能是否可用取决于其自身状态。"
        : database.status === "read_only_degraded"
          ? "此模块当前只允许读取，不能保存更改。"
          : null;
  return <div className="settings-muted">
    {summary ? <p>{summary}</p> : null}
    {database.reason ? <details><summary>查看技术详情</summary><p>{database.reason}</p></details> : null}
  </div>;
}

function QuarantineNotice({
  entries,
}: {
  entries: Array<{ domain: string; table: string; count: number }>;
}) {
  const total = entries.reduce((sum, e) => sum + e.count, 0);
  return (
    <div className="settings-error" role="alert">
      {total} 条历史记录因格式不兼容暂时无法读取。请联系技术支持确认处理方式，勿自行清理。
    </div>
  );
}

function StatusBadge({ status, upgradeBlocked = false }: { status: DatabaseHealthEntry["status"]; upgradeBlocked?: boolean }) {
  const labels: Record<string, string> = {
    ready: "正常",
    degraded: "降级",
    read_only_degraded: "只读",
    unavailable: "不可用",
    rebuilt: "功能已恢复",
  };
  const label = upgradeBlocked ? "升级已停止" : labels[status] ?? status;
  return <span className={`data-health-badge data-health-badge--${status}`}>{label}</span>;
}
