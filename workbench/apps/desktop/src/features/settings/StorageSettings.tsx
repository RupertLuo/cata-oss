// Boundary: Workbench Renderer storage cleanup presentation. Scan is user-triggered (never
// automatic). Modules are grouped by safety level: safe on top, caution in the middle,
// readonly (user data) at the bottom for reference only.

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { AlertTriangle, CheckCircle, ChevronDown, ChevronUp, FolderOpen, HardDrive, Loader, Trash2 } from "lucide-react";

import { formatBytes } from "../../platform/data-migration";
import { hasStorageSupport, storage, storagePlatform, type StorageModuleResult } from "../../platform/storage";
import { recordFailure } from "../../platform/error-diagnostics";

import "./StorageSettings.css";

// ---------------------------------------------------------------------------
// State management (useStorageManager hook)
// ---------------------------------------------------------------------------

type Phase = "idle" | "scanning" | "scanned" | "cleaning" | "cleaned";
type Safety = "safe" | "caution" | "caution-restart" | "readonly";

interface ModuleState {
  id: string;
  label: string;
  safety: Safety;
  description: string | null;
  sizeBytes: number;
  checked: boolean;
}

interface CleanResult {
  freedBytes: number;
  errors: { moduleId: string; error: string }[];
  pendingRestart: string[];
}

interface StorageState {
  phase: Phase;
  modules: ModuleState[];
  totalBytes: number;
  cleanResult: CleanResult | null;
}

type Action =
  | { type: "start-scan" }
  | { type: "scan-progress"; module: StorageModuleResult }
  | { type: "scan-done"; totalBytes: number; modules: StorageModuleResult[] }
  | { type: "scan-failed" }
  | { type: "toggle"; moduleId: string }
  | { type: "start-clean" }
  | { type: "clean-done"; result: CleanResult }
  | { type: "clean-cancelled" }
  | { type: "clean-failed" };

function toModuleState(m: StorageModuleResult): ModuleState {
  return { ...m, checked: m.safety === "safe" };
}

const INITIAL: StorageState = { phase: "idle", modules: [], totalBytes: 0, cleanResult: null };

function reducer(state: StorageState, action: Action): StorageState {
  switch (action.type) {
    case "start-scan":
      return { ...INITIAL, phase: "scanning" };
    case "scan-progress": {
      const exists = state.modules.some((m) => m.id === action.module.id);
      const modules = exists
        ? state.modules.map((m) => m.id === action.module.id ? toModuleState(action.module) : m)
        : [...state.modules, toModuleState(action.module)];
      return { ...state, modules };
    }
    case "scan-done":
      return { ...state, phase: "scanned", totalBytes: action.totalBytes, modules: action.modules.map(toModuleState) };
    case "scan-failed":
      return { ...state, phase: "idle" };
    case "toggle":
      return { ...state, modules: state.modules.map((m) => m.id === action.moduleId ? { ...m, checked: !m.checked } : m) };
    case "start-clean":
      return { ...state, phase: "cleaning", cleanResult: null };
    case "clean-done":
      return { ...state, phase: "cleaned", cleanResult: action.result };
    case "clean-failed":
      return { ...state, phase: "scanned" };
    case "clean-cancelled":
      return { ...state, phase: "scanned" };
    default:
      return state;
  }
}

/** Encapsulates scan/clean lifecycle — keeps the component focused on rendering. */
function useStorageManager() {
  const [state, dispatch] = useReducer(reducer, INITIAL);
  const unsubRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { unsubRef.current?.(); }, []);

  const scan = useCallback(async () => {
    dispatch({ type: "start-scan" });
    unsubRef.current?.();
    unsubRef.current = storage.onScanProgress((mod) => dispatch({ type: "scan-progress", module: mod }));
    try {
      const res = await storage.scan();
      if (res.status === "ok" && res.totalBytes != null && res.modules) {
        dispatch({ type: "scan-done", totalBytes: res.totalBytes, modules: res.modules });
      } else {
        dispatch({ type: "scan-failed" });
      }
    } catch (error) {
      recordFailure("storage.scan", error);
      dispatch({ type: "scan-failed" });
    } finally {
      unsubRef.current?.();
      unsubRef.current = null;
    }
  }, []);

  const clean = useCallback(async () => {
    const selected = state.modules.filter((m) => m.checked && m.safety !== "readonly");
    if (selected.length === 0) return;
    dispatch({ type: "start-clean" });
    try {
      const res = await storage.clean(selected.map((m) => m.id));
      if (res.status === "failed") { dispatch({ type: "clean-failed" }); return; }
      if (res.status === "cancelled") { dispatch({ type: "clean-cancelled" }); return; }
      dispatch({
        type: "clean-done",
        result: {
          freedBytes: (res.cleaned ?? []).reduce((s, c) => s + c.freedBytes, 0),
          errors: res.errors ?? [],
          pendingRestart: res.pendingRestart ?? [],
        },
      });
    } catch (error) {
      recordFailure("storage.clean", error);
      dispatch({ type: "clean-failed" });
    }
  }, [state.modules]);

  const toggle = useCallback((moduleId: string) => dispatch({ type: "toggle", moduleId }), []);

  const selectedBytes = state.modules
    .filter((m) => m.checked && m.safety !== "readonly")
    .reduce((s, m) => s + m.sizeBytes, 0);

  return { ...state, scan, clean, toggle, selectedBytes };
}

// ---------------------------------------------------------------------------
// Grouping helper
// ---------------------------------------------------------------------------

interface GroupedModules {
  safe: ModuleState[];
  caution: ModuleState[];
  readonly: ModuleState[];
}

function groupModules(modules: ModuleState[]): GroupedModules {
  const groups: GroupedModules = { safe: [], caution: [], readonly: [] };
  for (const m of modules) {
    if (m.safety === "safe") groups.safe.push(m);
    else if (m.safety === "readonly") groups.readonly.push(m);
    else groups.caution.push(m);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Root component
// ---------------------------------------------------------------------------

export function StorageSettings() {
  if (!hasStorageSupport()) return null;

  const sm = useStorageManager();
  const { safe, caution, readonly } = groupModules(sm.modules);
  const busy = sm.phase === "cleaning";

  return (
    <section className="settings-section storage-section">
      <header>
        <h2><HardDrive size={16} /> 存储空间</h2>
        <p>管理应用缓存和临时数据，释放磁盘空间。</p>
      </header>
      <div className="settings-fields">

        {sm.phase === "idle" && (
          <div className="storage-scan-prompt">
            <span className="settings-muted">点击扫描以查看各模块的磁盘占用。</span>
            <button className="secondary-button" onClick={sm.scan} type="button">扫描存储空间</button>
          </div>
        )}

        {sm.phase === "scanning" && (
          <div className="storage-scanning-row">
            <Loader size={14} className="spinning" /> 正在扫描存储空间…
          </div>
        )}

        {sm.phase !== "idle" && sm.phase !== "scanning" && (
          <>
            <ScanSummary totalBytes={sm.totalBytes} modules={sm.modules} busy={busy} onRescan={sm.scan} />
            <ModuleGroup label="安全清理" modules={safe} busy={busy} onToggle={sm.toggle} />
            <ModuleGroup label="谨慎清理" modules={caution} busy={busy} onToggle={sm.toggle} />
            <ReadonlyGroup modules={readonly} />
            {sm.phase === "cleaned" && sm.cleanResult && <CleanResultNotice result={sm.cleanResult} />}
            <CleanActionBar selectedBytes={sm.selectedBytes} busy={busy} onClean={sm.clean} phase={sm.phase} />
          </>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Sub-components — each owns one visual responsibility
// ---------------------------------------------------------------------------

function ScanSummary({ totalBytes, modules, busy, onRescan }: {
  totalBytes: number; modules: ModuleState[]; busy: boolean; onRescan: () => void;
}) {
  const cleanableBytes = modules.filter((m) => m.safety !== "readonly").reduce((s, m) => s + m.sizeBytes, 0);
  const userDataBytes = modules.filter((m) => m.safety === "readonly").reduce((s, m) => s + m.sizeBytes, 0);
  const pct = (b: number) => `${Math.max((b / totalBytes) * 100, b > 0 ? 1 : 0)}%`;

  return (
    <div className="storage-summary">
      <div className="storage-summary-header">
        <strong>应用总占用 {formatBytes(totalBytes)}</strong>
        <button className="secondary-button" disabled={busy} onClick={onRescan} type="button">重新扫描</button>
      </div>
      {totalBytes > 0 && (
        <div className="storage-usage-summary">
          <div className="storage-usage-bar">
            <span className="storage-bar-cleanable" style={{ width: pct(cleanableBytes) }} />
            <span className="storage-bar-userdata" style={{ width: pct(userDataBytes) }} />
          </div>
          <div className="storage-usage-legend">
            <span className="storage-legend-item"><span className="storage-legend-dot is-cleanable" />可清理 {formatBytes(cleanableBytes)}</span>
            <span className="storage-legend-item"><span className="storage-legend-dot is-userdata" />用户数据 {formatBytes(userDataBytes)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function ModuleGroup({ label, modules, busy, onToggle }: {
  label: string; modules: ModuleState[]; busy: boolean; onToggle: (id: string) => void;
}) {
  if (modules.length === 0) return null;
  return (
    <>
      <div className="storage-group-label">{label}</div>
      {modules.map((m) => (
        <CleanableModuleRow key={m.id} module={m} disabled={busy} onToggle={() => onToggle(m.id)} />
      ))}
    </>
  );
}

function CleanableModuleRow({ module: m, disabled, onToggle }: {
  module: ModuleState; disabled: boolean; onToggle: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isCaution = m.safety === "caution" || m.safety === "caution-restart";
  return (
    <div className="storage-module-row">
      <div className="storage-module-header">
        <label>
          <input type="checkbox" checked={m.checked} disabled={disabled} onChange={onToggle} />
          <span className="storage-module-name">{m.label}</span>
        </label>
        <span className="storage-module-size">{formatBytes(m.sizeBytes)}</span>
        {isCaution && (
          <span className="storage-module-badge is-caution">
            {m.safety === "caution-restart" ? "需重启" : "需重新下载"}
          </span>
        )}
        {m.description && (
          <button className="storage-module-toggle" onClick={() => setExpanded(!expanded)}
            type="button" aria-expanded={expanded} aria-label="展开说明">
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        )}
      </div>
      {expanded && m.description && <p className="storage-module-description">{m.description}</p>}
    </div>
  );
}

function ReadonlyGroup({ modules }: { modules: ModuleState[] }) {
  if (modules.length === 0) return null;
  return (
    <>
      <div className="storage-group-label">用户数据（仅供参考）</div>
      {modules.map((m) => (
        <div key={m.id} className="storage-readonly-row">
          <span>{m.label}</span>
          <span className="storage-module-size">{formatBytes(m.sizeBytes)}</span>
          <button className="secondary-button" onClick={() => storage.reveal(m.id).catch((e) => recordFailure("storage.reveal", e))}
            title={storagePlatform.revealAction} type="button">
            <FolderOpen size={14} /> 打开
          </button>
        </div>
      ))}
    </>
  );
}

function CleanActionBar({ selectedBytes, busy, onClean, phase }: {
  selectedBytes: number; busy: boolean; onClean: () => void; phase: Phase;
}) {
  return (
    <div className="storage-actions">
      <span>{selectedBytes > 0 ? `已选 ${formatBytes(selectedBytes)}` : "未选择任何项目"}</span>
      <button className="primary-button" disabled={selectedBytes === 0 || busy} onClick={onClean} type="button">
        {phase === "cleaning"
          ? <><Loader size={14} className="spinning" /> 清理中…</>
          : <><Trash2 size={14} /> 清理选中项{selectedBytes > 0 ? ` (${formatBytes(selectedBytes)})` : ""}</>}
      </button>
    </div>
  );
}

function CleanResultNotice({ result }: { result: CleanResult }) {
  const hasErrors = result.errors.length > 0;
  return (
    <div className={`storage-result ${hasErrors ? "is-error" : "is-success"}`}>
      {hasErrors
        ? <><AlertTriangle size={14} />部分模块清理失败：{result.errors.map((e) => e.error).join("；")}</>
        : <><CheckCircle size={14} />已释放 {formatBytes(result.freedBytes)}{result.pendingRestart.length > 0 && "，部分更改将在重启后生效"}</>}
    </div>
  );
}
