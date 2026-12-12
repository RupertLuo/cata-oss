// Boundary: Electron desktop host; disk storage scanning and cleanup.
// Provides a module registry of known storage locations, size calculation, and safe cleanup
// for caches, logs, and other regenerable data. Business data modules are scan-only (readonly).

import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { desktopRuntimeRoot } from "./desktop-runtime-coordinator.mjs";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

// ---------------------------------------------------------------------------
// Filesystem helpers  (declared first — referenced by module clean functions)
// ---------------------------------------------------------------------------

// Windows may refuse to delete files held by Chromium or other processes.
// A single retry after a short pause covers the common case where the holder
// releases the lock between attempts. Persistent failures are logged, never thrown.
const RETRY_ELIGIBLE_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_DELAY_MS = 500;

async function safeRemove(dirPath) {
  try {
    await fs.rm(dirPath, { recursive: true, force: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (RETRY_ELIGIBLE_CODES.has(error?.code)) {
      await delay(RETRY_DELAY_MS);
      try {
        await fs.rm(dirPath, { recursive: true, force: true });
      } catch (retryError) {
        recordElectronBestEffortFailure("storage.safeRemove.retry", retryError);
      }
    } else {
      throw error;
    }
  }
}

async function safeRemoveFile(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (RETRY_ELIGIBLE_CODES.has(error?.code)) {
      await delay(RETRY_DELAY_MS);
      try {
        await fs.unlink(filePath);
      } catch (retryError) {
        recordElectronBestEffortFailure("storage.safeRemoveFile.retry", retryError);
      }
    } else {
      throw error;
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function runtimeComponentsRoot(ctx) {
  if (!ctx.homedir) return null;
  try {
    const platform = process.platform === "darwin" ? "darwin-arm64" : "windows-x64";
    return desktopRuntimeRoot(ctx.homedir, platform);
  } catch {
    return null;
  }
}

function updaterCachePath(ctx) {
  if (!ctx.cachePath) return null;
  // electron-updater stores downloads under <system-cache>/<name>-updater/.
  // macOS: ~/Library/Caches/<name>-updater/
  // Windows: %LOCALAPPDATA%/<name>-updater/
  // The directory name derives from productName in electron-builder config.
  const candidates = [
    path.join(ctx.cachePath, "cata-updater"),
    path.join(ctx.cachePath, "Cata-updater"),
    path.join(ctx.cachePath, "catalyst-preview-updater"),
    path.join(ctx.cachePath, "catalyst-updater"),
    path.join(ctx.cachePath, "Catalyst-updater"),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

// ---------------------------------------------------------------------------
// Module registry
// ---------------------------------------------------------------------------

// safety levels:
//   "safe"             – regenerable cache/log, default checked, no side-effects
//   "caution"          – user-visible impact, default unchecked, needs confirmation
//   "caution-restart"  – requires app restart to take effect
//   "readonly"         – display size only, no cleanup offered

// Shared directory-name lists. Referenced by both `paths` (scan) and `clean` so
// the two stay in sync automatically — the freedBytes timing bug showed why a
// single source of truth matters.
const APP_CACHE_DIRS = [
  "Cache", "Code Cache", "GPUCache",
  "DawnGraphiteCache", "DawnWebGPUCache",
  "Shared Dictionary", "Session Storage", "Dictionaries",
];
const BROWSER_DATA_DIRS = [
  "Local Storage", "IndexedDB", "Service Worker", "blob_storage",
];
const LOG_DIRS = ["logs", "diagnostics", "Crashpad"];

function defineModules() {
  return [
    // ── Safe ────────────────────────────────────────────────────────────
    {
      id: "app-cache",
      label: "应用缓存",
      safety: "safe",
      description: "GPU 渲染、代码编译和网络缓存。清理后首次启动可能略慢。",
      paths: (ctx) => APP_CACHE_DIRS.map((p) => path.join(ctx.dataRoot, p)),
      clean: async (ctx) => {
        if (ctx.session) {
          try { await ctx.session.clearCache(); } catch { /* best-effort */ }
          try { await ctx.session.clearCodeCaches({}); } catch { /* best-effort */ }
        }
        for (const dir of APP_CACHE_DIRS) {
          await safeRemove(path.join(ctx.dataRoot, dir));
        }
      },
    },
    {
      id: "logs",
      label: "日志与诊断",
      safety: "safe",
      description: "错误日志、崩溃报告和诊断数据。清理后不影响功能，仅丢失历史诊断记录。",
      paths: (ctx) => LOG_DIRS.map((p) => path.join(ctx.dataRoot, p)),
      extraFiles: (ctx) => [
        path.join(ctx.dataRoot, "runtime", "agent-home", "logs_2.sqlite"),
      ],
      clean: async (ctx) => {
        for (const dir of LOG_DIRS) {
          await safeRemove(path.join(ctx.dataRoot, dir));
        }
        await safeRemoveFile(
          path.join(ctx.dataRoot, "runtime", "agent-home", "logs_2.sqlite"),
        );
      },
    },
    {
      id: "update-cache",
      label: "更新缓存",
      safety: "safe",
      description: "已安装更新的残留下载包。清理后不影响当前版本。",
      paths: (ctx) => {
        const p = updaterCachePath(ctx);
        return p ? [p] : [];
      },
      clean: async (ctx) => {
        const p = updaterCachePath(ctx);
        if (p) await safeRemove(p);
      },
    },

    // ── Caution ─────────────────────────────────────────────────────────
    {
      id: "browser-data",
      label: "浏览器数据",
      safety: "caution-restart",
      description: "本地存储、IndexedDB 等。清理后界面偏好和嵌入浏览器登录态将丢失，需重启应用。",
      paths: (ctx) => BROWSER_DATA_DIRS.map((p) => path.join(ctx.dataRoot, p)),
      clean: async (ctx) => {
        if (ctx.session) {
          try {
            await ctx.session.clearStorageData({
              storages: ["localstorage", "indexdb", "serviceworkers"],
            });
          } catch { /* best-effort */ }
        }
        for (const dir of BROWSER_DATA_DIRS) {
          await safeRemove(path.join(ctx.dataRoot, dir));
        }
      },
    },
    {
      id: "voice-model",
      label: "语音模型",
      safety: "caution",
      description: "包含已安装的 FunASR 模型和可复用下载包，因此总占用通常大于单个约 835 MB 的下载包。清理后下次使用会议转写时将重新下载，下载完成前语音转写不可用。",
      paths: (ctx) => {
        const root = runtimeComponentsRoot(ctx);
        return root ? [root] : [];
      },
      preCleanCheck: (ctx) => {
        if (ctx.runtimePreparationActive) {
          return { blocked: true, reason: "语音模型正在使用中，请稍后再试。" };
        }
        return { blocked: false };
      },
      clean: async (ctx) => {
        const root = runtimeComponentsRoot(ctx);
        if (root) await safeRemove(root);
        await safeRemove(path.join(ctx.dataRoot, "funasr"));
        await safeRemove(path.join(ctx.dataRoot, "runtime-tools"));
      },
    },

    // ── Readonly (display only) ─────────────────────────────────────────
    {
      id: "retained-data",
      label: "保留的旧内容",
      safety: "readonly",
      description: "故障恢复时保留的原数据，尚未找回的内容可能仍在其中。请勿自行清理。",
      paths: (ctx) => [path.join(ctx.dataRoot, ".quarantined-data")],
    },
    {
      id: "conversations",
      label: "对话历史",
      safety: "readonly",
      paths: (ctx) => [ctx.codexHome ?? path.join(ctx.dataRoot, "runtime", "agent-home")],
    },
    {
      id: "workspaces",
      label: "项目与产物",
      safety: "readonly",
      paths: (ctx) => [ctx.conversationWorkspaceRoot ?? path.join(ctx.dataRoot, "cw")],
    },
    {
      id: "meetings",
      label: "会议录音",
      safety: "readonly",
      paths: (ctx) => [path.join(ctx.domainDataRoot ?? ctx.dataRoot, "meetings")],
    },
    {
      id: "transcriptions",
      label: "会议纪要",
      safety: "readonly",
      paths: (ctx) => [path.join(ctx.domainDataRoot ?? ctx.dataRoot, "meeting-transcriptions-v1")],
    },
    {
      id: "ppt-pro",
      label: "PPT 工坊",
      safety: "readonly",
      paths: (ctx) => [ctx.pptProDataRoot ?? path.join(ctx.dataRoot, "ppt-pro-v1")],
    },
    {
      id: "research",
      label: "研究仓库",
      safety: "readonly",
      paths: (ctx) => [path.join(ctx.domainDataRoot ?? ctx.dataRoot, "research-repository")],
    },
    {
      id: "transfer-station",
      label: "传输站",
      safety: "readonly",
      paths: (ctx) => [path.join(ctx.domainDataRoot ?? ctx.dataRoot, "transfer-station-v1")],
    },
    {
      id: "selected-channel",
      label: "内容订阅",
      safety: "readonly",
      paths: (ctx) => [path.join(ctx.domainDataRoot ?? ctx.dataRoot, "selected-channel")],
    },
  ];
}

// ---------------------------------------------------------------------------
// Size calculation
// ---------------------------------------------------------------------------

/**
 * Compute total byte size of a directory tree.
 * macOS uses `du -sk` for speed; all other platforms use a parallel stat walk.
 */
async function dirSize(dirPath) {
  if (!existsSync(dirPath)) return 0;
  if (process.platform === "darwin") {
    try {
      const result = await execFilePromise("du", ["-sk", dirPath]);
      const kb = parseInt(result.stdout.split("\t")[0], 10);
      return Number.isFinite(kb) ? kb * 1024 : 0;
    } catch {
      return fsSizeParallel(dirPath);
    }
  }
  return fsSizeParallel(dirPath);
}

/** Parallel recursive stat walk — each directory level fans out concurrently. */
async function fsSizeParallel(dirPath) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const sizes = await Promise.all(entries.map(async (entry) => {
      const fullPath = path.join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) return await fsSizeParallel(fullPath);
        if (entry.isFile()) return (await fs.stat(fullPath)).size;
      } catch { /* skip unreadable / locked / removed */ }
      return 0;
    }));
    return sizes.reduce((a, b) => a + b, 0);
  } catch { /* directory removed concurrently or inaccessible */ }
  return 0;
}

function execFilePromise(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

/** Compute the aggregate byte size of one module's paths + extraFiles. */
async function scanModule(mod, ctx) {
  const dirs = mod.paths?.(ctx) ?? [];
  const files = mod.extraFiles?.(ctx) ?? [];
  const sizes = await Promise.all([
    ...dirs.map((d) => dirSize(d)),
    ...files.map(async (f) => { try { return (await fs.stat(f)).size; } catch { return 0; } }),
  ]);
  return {
    id: mod.id,
    label: mod.label,
    safety: mod.safety,
    description: mod.description ?? null,
    sizeBytes: sizes.reduce((a, b) => a + b, 0),
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const MODULES = defineModules();
const MODULE_MAP = new Map(MODULES.map((m) => [m.id, m]));

/**
 * Scan all storage modules concurrently. Reports each completed module via
 * the optional `onProgress` callback so the UI can render incrementally.
 */
export async function scanStorage(ctx, onProgress) {
  const results = await Promise.all(MODULES.map(async (mod) => {
    try {
      const result = await scanModule(mod, ctx);
      onProgress?.(result);
      return result;
    } catch (error) {
      recordElectronBestEffortFailure(`storage.scan.${mod.id}`, error);
      const fallback = { id: mod.id, label: mod.label, safety: mod.safety, description: mod.description ?? null, sizeBytes: 0 };
      onProgress?.(fallback);
      return fallback;
    }
  }));
  return { totalBytes: results.reduce((s, r) => s + r.sizeBytes, 0), modules: results };
}

/** Describe caution cleanup from the Main-owned registry; Renderer labels are never trusted. */
export function describeCautionCleanup(ctx, moduleIds) {
  return moduleIds.flatMap((id) => {
    const mod = MODULE_MAP.get(id);
    if (!mod || (mod.safety !== "caution" && mod.safety !== "caution-restart")) {
      return [];
    }
    return [{
      id: mod.id,
      label: mod.label,
      paths: (mod.paths?.(ctx) ?? []).filter((candidate) => existsSync(candidate)),
      restartRequired: mod.safety === "caution-restart",
    }];
  });
}

/**
 * Clean selected modules by ID. Measures each module's size BEFORE executing
 * the clean function so that freed bytes are accurate even when session APIs
 * (clearCache, clearCodeCaches) empty directory contents ahead of fs.rm.
 */
export async function cleanStorage(ctx, moduleIds) {
  const cleaned = [];
  const errors = [];
  const pendingRestart = [];

  for (const id of moduleIds) {
    const mod = MODULE_MAP.get(id);
    if (!mod || mod.safety === "readonly" || !mod.clean) {
      errors.push({ moduleId: id, error: "Module not found or not cleanable." });
      continue;
    }
    if (mod.preCleanCheck) {
      const check = mod.preCleanCheck(ctx);
      if (check.blocked) { errors.push({ moduleId: id, error: check.reason }); continue; }
    }
    if (mod.safety === "caution-restart") pendingRestart.push(id);

    try {
      const sizeBefore = (await scanModule(mod, ctx)).sizeBytes;
      await mod.clean(ctx);
      cleaned.push({ moduleId: id, freedBytes: sizeBefore });
    } catch (error) {
      recordElectronBestEffortFailure(`storage.clean.${id}`, error);
      errors.push({ moduleId: id, error: error?.message ?? "Cleanup failed." });
    }
  }
  return { cleaned, errors, pendingRestart };
}

/** Return the first existing directory path for a given module (for reveal). */
export function revealPath(ctx, moduleId) {
  const mod = MODULE_MAP.get(moduleId);
  if (!mod) return null;
  return (mod.paths?.(ctx) ?? []).find((dir) => existsSync(dir)) ?? null;
}
