// Boundary: Renderer platform adapter for the storage scan/clean host APIs.
// Thin typed wrappers over window.catalystDesktop.storage so components don't
// touch the global bridge directly. Platform-specific labels are resolved here
// so that UI components never branch on the host platform.

import type { DesktopPlatform } from "./desktop-bootstrap";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface StorageModuleResult {
  id: string;
  label: string;
  safety: "safe" | "caution" | "caution-restart" | "readonly";
  description: string | null;
  sizeBytes: number;
}

export interface StorageScanResponse {
  status: "ok" | "failed";
  totalBytes?: number;
  modules?: StorageModuleResult[];
  code?: string;
  message?: string;
}

export interface StorageCleanResponse {
  status: "ok" | "partial" | "cancelled" | "failed";
  cleaned?: { moduleId: string; freedBytes: number }[];
  errors?: { moduleId: string; error: string }[];
  pendingRestart?: string[];
  code?: string;
  message?: string;
}

// ---------------------------------------------------------------------------
// Platform labels — resolved once, consumed by components without branching.
// ---------------------------------------------------------------------------

interface StoragePlatformLabels {
  /** Button tooltip / accessible label for "reveal in file manager". */
  revealAction: string;
}

const LABELS_BY_PLATFORM: Record<DesktopPlatform, StoragePlatformLabels> = {
  darwin: { revealAction: "在 Finder 中打开" },
  win32:  { revealAction: "在资源管理器中打开" },
  linux:  { revealAction: "在文件管理器中打开" },
};

const detectedPlatform: DesktopPlatform | undefined =
  typeof window !== "undefined" ? window.catalystDesktop?.platform : undefined;

export const storagePlatform: StoragePlatformLabels =
  LABELS_BY_PLATFORM[detectedPlatform ?? "darwin"] ?? LABELS_BY_PLATFORM.darwin;

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

const bridge = () => window.catalystDesktop;

export function hasStorageSupport(): boolean {
  return Boolean(window.catalystDesktop?.storage);
}

export const storage = {
  scan: (): Promise<StorageScanResponse> => bridge().storage.scan(),
  clean: (moduleIds: string[]): Promise<StorageCleanResponse> => bridge().storage.clean(moduleIds),
  reveal: (moduleId: string) => bridge().storage.reveal(moduleId),
  onScanProgress: (callback: (module: StorageModuleResult) => void) =>
    bridge()?.storage?.onScanProgress(callback) ?? (() => {}),
};
