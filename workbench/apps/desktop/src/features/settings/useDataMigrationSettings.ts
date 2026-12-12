// Renderer projection and actions only; host retains migration and deletion authority.
import { useCallback, useEffect, useRef, useState } from "react";

import {
  decodeStableError,
  toAppFailure,
  type AppFailure,
} from "../../local-backend/app-failure";
import {
  LocalApiError,
  markLocalApiFailureRecorded,
} from "../../local-backend/local-api-error";
import { recordFailure } from "../../platform/error-diagnostics";
import {
  dataRoot,
  formatBytes,
  migration,
} from "../../platform/data-migration";

type RootInfo = Awaited<ReturnType<typeof dataRoot.get>>;
type DetectResult = Extract<
  Awaited<ReturnType<typeof migration.detect>>,
  { status: "ok" }
>;
type RunResult = Awaited<ReturnType<typeof migration.run>>;
type DeletionInfo = Extract<
  Awaited<ReturnType<typeof migration.describeDeletion>>,
  { status: "ok" }
>;
type RootTransfer =
  | { state: "running"; target: string; step: string }
  | { state: "scheduled"; root: string };

export function useDataMigrationSettings() {
  const [info, setInfo] = useState<RootInfo | null>(null);
  const [detect, setDetect] = useState<DetectResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const [runResult, setRunResult] = useState<RunResult | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [deletion, setDeletion] = useState<DeletionInfo | null>(null);
  const [rootTransfer, setRootTransfer] = useState<RootTransfer | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    const nextInfo = await dataRoot.get();
    if (!mounted.current) return;
    setInfo(nextInfo);
    if (nextInfo.source === "env") {
      setDetect(null);
      return;
    }
    const nextDetect = await migration.detect();
    if (!mounted.current) return;
    if (nextDetect.status !== "ok") {
      throwNativeResult(nextDetect, {
        message: "Legacy Catalyst data could not be inspected.",
        action: "Retry after checking the data storage device.",
      });
    }
    setDetect(nextDetect);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh().catch((error) => {
      recordFailure("data-migration.status.read", error);
      setFailure(
        toAppFailure(error, {
          status: null,
          code: "data_migration_status_failed",
          message: "The data location and migration status could not be read.",
          action: "Retry after checking the data storage device.",
          retryable: true,
          diagnostic: null,
        }),
      );
    });
    const unsubscribe = migration.onProgress((payload) => {
      setProgress(
        payload.detail ? `${payload.step} · ${payload.detail}` : payload.step,
      );
    });
    const unsubscribeRoot = dataRoot.onProgress((payload) => {
      setRootTransfer((current) =>
        current?.state === "running"
          ? { ...current, step: dataRootProgressLabel(payload.step) }
          : current,
      );
    });
    return () => {
      mounted.current = false;
      unsubscribe();
      unsubscribeRoot();
    };
  }, [refresh]);

  const guard = useCallback(
    async (key: string, action: () => Promise<void>) => {
      setBusy(key);
      setNotice(null);
      setFailure(null);
      try {
        await action();
      } catch (error) {
        recordFailure(dataMigrationOperation(key), error);
        setFailure(
          toAppFailure(error, {
            status: null,
            code: "data_migration_action_failed",
            message: "The data location operation could not be completed.",
            action: "Retry after checking the data storage device.",
            retryable: true,
            diagnostic: null,
          }),
        );
      } finally {
        if (mounted.current) setBusy(null);
      }
    },
    [],
  );

  const changeLocation = () =>
    guard("change-location", async () => {
      const picked = await dataRoot.pick();
      if (!picked) return;
      setRootTransfer({
        state: "running",
        target: picked,
        step: "正在准备迁移个人数据…",
      });
      try {
        const outcome = await dataRoot.set(picked, true);
        if (outcome.status !== "ok") {
          throwNativeResult(outcome, {
            message: "The selected data location could not be activated.",
            action: "Reconnect the storage device or choose another location.",
          });
        }
        setRestartRequired(outcome.restartRequired);
        setRootTransfer({ state: "scheduled", root: outcome.root });
      } catch (error) {
        setRootTransfer(null);
        throw error;
      }
    });

  const restoreDefault = () =>
    guard("restore-default", async () => {
      const outcome = await dataRoot.clear();
      if (outcome.status !== "ok") {
        throwNativeResult(outcome, {
          message: "The default data location could not be restored.",
          action: "Check access to the default storage location and retry.",
        });
      }
      setRestartRequired(outcome.restartRequired);
      setNotice({
        kind: "info",
        text: "已安排迁回默认数据目录，将在重启后的无写入阶段执行。",
      });
    });

  const runMigration = () =>
    guard("run", async () => {
      setProgress("准备中…");
      const result = await migration.run();
      setRunResult(result);
      setProgress(null);
      if (result.status === "failed") {
        throwNativeResult(result, {
          message: "Legacy Catalyst data could not be migrated.",
          action: "Check both storage locations and retry the migration.",
        });
      }
      if (
        result.status === "incomplete-import" ||
        result.status === "incomplete-relocation"
      ) {
        return;
      }
      await refresh();
    });

  const requestDelete = () =>
    guard("describe-delete", async () => {
      const result = await migration.describeDeletion();
      if (result.status !== "ok") {
        throwNativeResult(result, {
          message: "Legacy Catalyst data could not be inspected.",
          action: "Check access to the legacy data location and retry.",
        });
      }
      setDeletion(result);
    });

  const confirmDelete = () =>
    guard("delete", async () => {
      const outcome = await migration.deleteLegacy();
      setDeletion(null);
      if (outcome.status === "ok" && "pending" in outcome && outcome.pending) {
        setNotice({
          kind: "info",
          text: "旧数据已安全隔离，尚未永久删除或计入已释放空间。",
        });
        await refresh();
        return;
      }
      if (outcome.status === "failed") {
        throwNativeResult(
          {
            ...outcome,
            code: outcome.code ?? outcome.reason ?? "migration_delete_failed",
          },
          {
            message: "Legacy Catalyst data could not be deleted.",
            action: "Check access to the legacy data location and retry.",
          },
        );
      }
      setNotice({
        kind: "info",
        text: `已清理旧数据，释放 ${formatBytes(outcome.freedBytes)}。`,
      });
      await refresh();
    });

  const legacy = detect?.report;
  const chat = legacy?.chat;
  const canMigrate = Boolean(
    legacy?.exists &&
    (legacy.hasOldFormat || legacy.hasNewFormat) &&
    !detect?.alreadyMigrated,
  );
  const reclaimSafe =
    runResult?.status === "completed"
      ? isReclaimSafeManifest(runResult.manifest)
      : detect?.alreadyMigrated === true &&
        isReclaimSafeManifest(detect.manifest);
  const isManagedRoot = info?.source === "env";

  return {
    info,
    detect,
    busy,
    notice,
    failure,
    restartRequired,
    runResult,
    progress,
    deletion,
    rootTransfer,
    legacy,
    chat,
    canMigrate,
    reclaimSafe,
    isManagedRoot,
    changeLocation,
    restoreDefault,
    runMigration,
    requestDelete,
    confirmDelete,
    cancelDelete: () => setDeletion(null),
    relaunch: () => {
      void dataRoot.relaunch();
    },
  };
}

function isReclaimSafeManifest(
  manifest: DetectResult["manifest"] | undefined,
): boolean {
  return (
    manifest?.version === 2 &&
    manifest.mode === "relocation" &&
    manifest.status === "completed" &&
    manifest.completeForRelocation === true &&
    manifest.businessCompatibilityComplete === true &&
    manifest.reclaimSafe === true
  );
}

function dataRootProgressLabel(step: string): string {
  return (
    (
      {
        "stopping-local-backend": "正在停止本地后端…",
        "scheduling-relocation": "正在登记安全迁移…",
        "pending-restart": "迁移已安排，等待重启…",
        relocate: "正在复制个人数据…",
        chat: "正在迁移历史对话…",
        files: "正在复制用户文件…",
        "saving-pointer": "正在保存新的数据位置…",
        done: "正在完成迁移…",
      } as Record<string, string>
    )[step] ?? "正在迁移个人数据…"
  );
}

function dataMigrationOperation(key: string): string {
  return (
    (
      {
        "change-location": "data-root.change",
        "restore-default": "data-root.restore-default",
        run: "data-migration.run",
        "describe-delete": "data-migration.describe-delete",
        delete: "data-migration.delete",
      } as Record<string, string>
    )[key] ?? "data-migration.action"
  );
}

function throwNativeResult(
  result: {
    code: string;
    diagnosticRecorded?: true;
    message?: string;
    diagnostic?: {
      source: "electron" | "native";
      rawCode?: string;
      rawMessage?: string;
      rawAction?: string;
    };
  },
  fallback: { message: string; action: string },
): never {
  const failure = decodeStableError({
    code: result.code,
    message: result.message ?? fallback.message,
    action: fallback.action,
    retryable: true,
    diagnostic: result.diagnostic,
  });
  const error = new LocalApiError(failure.status ?? 0, failure);
  if (result.diagnosticRecorded === true) markLocalApiFailureRecorded(error);
  throw error;
}
