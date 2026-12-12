// Boundary: Renderer type contract for the allowlisted Electron preload bridge; contains no host implementation.

import type {
  DesktopLocalBackendBootstrap,
  FileRootTarget,
  TurnAttachment,
} from "../local-backend/contracts";
import type { PptProFile } from "../local-backend/ppt-pro/contracts";
import type { MicrophonePermissionResult } from "./microphone-permission";
import type { ConversationImageThumbnail } from "./turn-attachments";
import type { LocalBackendStartupProgress } from "./desktop-bootstrap";
import type {
  DesktopUpdatePreferences,
  DesktopUpdateState,
} from "../state/desktop-update";
import type { RendererObservabilityRecord } from "./observability-events";

interface NativeOperationFailure {
  action?: string;
  code: string;
  diagnosticRecorded?: true;
  message?: string;
  retryable?: boolean;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}

declare global {
  interface Window {
    catalystDesktop: {
      shareInbox?: import("./share-inbox").ShareInboxBridge;
      evidence?: {
        status?(
          threadId: string,
          reference: { version: 1; path: string; digest: string },
        ): Promise<
          import("../features/evidence/evidence-review").EvidenceReviewStatus
        >;
        setReviewed?(
          threadId: string,
          reference: { version: 1; path: string; digest: string },
          request: import("../features/evidence/evidence-review").EvidenceReviewWrite,
        ): Promise<
          import("../features/evidence/evidence-review").EvidenceReviewStatus
        >;
        resolve(
          threadId: string,
          reference: { version: 1; path: string; digest: string },
        ): Promise<{
          artifactId: string;
          digest: string;
          path: string;
          name: string;
          mimeType: string;
          hasNewerVersion?: boolean;
          hasOtherVersions?: boolean;
        }>;
      };
      visualizations?: {
        open(request: {
          threadId: string;
          reference: {
            version: 1;
            path: string;
            digest: string;
            title: string;
          };
        }): Promise<{
          id: string;
          url: string;
          artifactId: string;
          partition: string;
        }>;
        close(id: string): Promise<void>;
        theme(id: string, theme: "light" | "dark"): Promise<void>;
      };
      platform: "darwin" | "linux" | "win32";
      getVersion(): Promise<string>;
      setWorkbenchTheme(theme: "light" | "dark"): Promise<void>;
      getWindowActivity(): Promise<{ focused: boolean; visible: boolean }>;
      onWindowActivityChanged(
        callback: (activity: { focused: boolean; visible: boolean }) => void,
      ): () => void;
      startLocalBackend(): Promise<DesktopLocalBackendBootstrap>;
      shutdownLocalBackend(): Promise<void>;
      recoverLocalBackend(): Promise<DesktopLocalBackendBootstrap>;
      onLocalBackendStartupProgress(
        callback: (progress: LocalBackendStartupProgress) => void,
      ): () => void;
      localBackend: {
        request(descriptor: LocalBackendRequest): Promise<LocalBackendResponse>;
        subscribe(
          after: number,
        ): Promise<{ serviceInstanceId: string; latest: number }>;
        businessReady(proof: {
          serviceInstanceId: string;
          latest: number;
        }): Promise<void>;
        onEvent(
          callback: (payload: LocalBackendEventPayload) => void,
        ): () => void;
      };
      desktopUpdate: {
        status(): Promise<DesktopUpdateState>;
        check(): Promise<void>;
        download(): Promise<void>;
        requestInstall(): Promise<DesktopUpdateState>;
        cancelInstall(): Promise<boolean>;
        retryRecovery(): Promise<void>;
        preferences(): Promise<DesktopUpdatePreferences>;
        setPreferences(
          preferences: DesktopUpdatePreferences,
        ): Promise<DesktopUpdatePreferences>;
        onState(callback: (state: unknown) => void): () => void;
      };
      desktopModels: {
        status(): Promise<unknown>;
        onState(callback: (state: unknown) => void): () => void;
      };
      requestMicrophoneAccess(): Promise<
        | MicrophonePermissionResult
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      openMicrophoneSettings(): Promise<
        { status: "opened" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      pickProjectDirectory(): Promise<
        string | null | ({ status: "failed" } & NativeOperationFailure)
      >;
      createEmptyProject(
        name: string,
      ): Promise<
        | { status: "created"; name: string; root: string }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      inspectProjectRoot(
        root: string,
      ): Promise<
        | { status: "available"; root: string }
        | ({ status: "unavailable" } & NativeOperationFailure)
      >;
      createProjectDirectory(): Promise<
        | { status: "created"; root: string }
        | { status: "cancelled" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      showProjectInFolder(
        root: string,
      ): Promise<
        { status: "shown" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      pickTurnAttachments(): Promise<
        | TurnAttachment[]
        | null
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      pickTurnAttachmentDirectories(): Promise<
        | TurnAttachment[]
        | null
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      inspectTurnAttachment(
        path: string,
      ): Promise<
        TurnAttachment | null | ({ status: "failed" } & NativeOperationFailure)
      >;
      inspectTurnAttachments(
        paths: string[],
      ): Promise<
        TurnAttachment[] | ({ status: "failed" } & NativeOperationFailure)
      >;
      inspectConversationImageThumbnail(
        path: string,
      ): Promise<ConversationImageThumbnail | null>;
      openTurnAttachment(
        path: string,
      ): Promise<
        { status: "opened" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      revealTurnAttachment(
        path: string,
      ): Promise<
        { status: "shown" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      copyImage(
        path: string,
      ): Promise<
        { status: "copied" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      importTurnAttachment(
        file: File,
      ): Promise<
        TurnAttachment | null | ({ status: "failed" } & NativeOperationFailure)
      >;
      importTurnAttachments(
        files: File[],
        source?: "drop" | "paste",
        importKey?: string,
      ): Promise<
        TurnAttachment[] | ({ status: "failed" } & NativeOperationFailure)
      >;
      cancelAttachmentImport(importKey: string): Promise<
        { status: "aborted" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      finishAttachmentImport(importKey: string, retain: boolean): Promise<
        { status: "retained" | "aborted" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      pickPptProFiles(
        kind: "reference" | "source" | "template",
      ): Promise<PptProFile[] | null>;
      importPptProFile(
        file: File,
        kind: "reference" | "source" | "template",
      ): Promise<PptProFile | null>;
      releasePptProFile(fileId: string): Promise<void>;
      readProjectFilePreview(
        root: string,
        relativePath: string,
      ): Promise<ProjectFilePreview>;
      openProjectFile(
        root: string,
        relativePath: string,
      ): Promise<
        { status: "opened" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      openProjectFileWith(
        root: string,
        relativePath: string,
      ): Promise<
        | { status: "opened" }
        | { status: "cancelled" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      renameProjectFile(
        root: string,
        relativePath: string,
        name: string,
      ): Promise<
        | { status: "renamed"; relativePath: string }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      deleteProjectFile(
        root: string,
        relativePath: string,
      ): Promise<
        { status: "trashed" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      readWorkspaceFileBytes(
        target: FileRootTarget,
        relativePath: string,
      ): Promise<FileBytesResult>;
      openWorkspaceFile(
        target: FileRootTarget,
        relativePath: string,
      ): Promise<
        { status: "opened" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      openWorkspaceFileWith(
        target: FileRootTarget,
        relativePath: string,
      ): Promise<
        | { status: "opened" }
        | { status: "cancelled" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      renameWorkspaceFile(
        target: FileRootTarget,
        relativePath: string,
        name: string,
      ): Promise<
        | { status: "renamed"; relativePath: string }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      deleteWorkspaceFile(
        target: FileRootTarget,
        relativePath: string,
      ): Promise<
        { status: "trashed" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      saveArtifact(
        artifactId: string,
        name: string,
      ): Promise<
        | { status: "saved"; path: string }
        | { status: "cancelled" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      saveArtifactBytes(
        name: string,
        contentBase64: string,
      ): Promise<
        | { status: "saved"; path: string }
        | { status: "cancelled" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      saveRecording(
        sourcePath: string,
        name: string,
      ): Promise<
        | { status: "saved"; path: string }
        | { status: "cancelled" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      openArtifact(
        materializedPath: string,
      ): Promise<
        | { status: "opened"; path: string }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      readFileBytes(filePath: string): Promise<FileBytesResult>;
      openInDefaultBrowser(
        url: string,
      ): Promise<
        { status: "opened" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      copyFilePath(
        filePath: string,
      ): Promise<
        { status: "copied" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      copyFileContent(
        filePath: string,
      ): Promise<
        | { status: "copied"; mode: "text" | "image" | "file" }
        | ({ status: "failed" } & NativeOperationFailure)
      >;
      openFileWith(
        filePath: string,
      ): Promise<
        { status: "shown" } | ({ status: "failed" } & NativeOperationFailure)
      >;
      notifications: {
        turnComplete(payload?: {
          failed?: boolean;
        }): Promise<{ shown: boolean }>;
        approval(): Promise<{ shown: boolean }>;
      };
      diagnostics: {
        record(record: DiagnosticRecordInput): Promise<void>;
        event(record: RendererObservabilityRecord): Promise<void>;
        exportBundle(): Promise<DiagnosticExportResult>;
        exportLocalDiagnosis(): Promise<DiagnosticExportResult>;
        copySupportSummary(): Promise<DiagnosticCopyResult>;
        copyLocalGuidance(): Promise<DiagnosticCopyResult>;
      };
      browserHost: {
        tabs(
          request: BrowserHostIdentity & {
            op: "list" | "new" | "select" | "close";
            page?: string;
            url?: string;
          },
        ): Promise<BrowserHostStatus>;
        onActivity(
          callback: (activity: BrowserHostActivity) => void,
        ): () => void;
        status(request: BrowserHostIdentity): Promise<BrowserHostStatus>;
        show(request: BrowserHostLayoutRequest): Promise<BrowserHostStatus>;
        hide(request: BrowserHostIdentity): Promise<BrowserHostStatus>;
        setBounds(
          request: BrowserHostBoundsRequest,
        ): Promise<BrowserHostStatus>;
        open(request: BrowserHostOpenRequest): Promise<BrowserHostStatus>;
        back(request: BrowserHostIdentity): Promise<BrowserHostStatus>;
        forward(request: BrowserHostIdentity): Promise<BrowserHostStatus>;
        reload(request: BrowserHostIdentity): Promise<BrowserHostStatus>;
        setZoom(request: BrowserHostZoomRequest): Promise<BrowserHostStatus>;
      };
      browserSurface: {
        show(request: BrowserSurfaceRequest): Promise<BrowserSurfaceStatus>;
        resize(
          request: BrowserSurfaceLayoutRequest,
        ): Promise<BrowserSurfaceStatus>;
        close(request: BrowserSurfaceIdentity): Promise<BrowserSurfaceStatus>;
      };
      qccBrowserSurface: {
        show(
          bounds: QccBrowserSurfaceBounds,
        ): Promise<QccBrowserSurfaceOpenStatus>;
        resize(
          handle: string,
          bounds: QccBrowserSurfaceBounds,
        ): Promise<BrowserSurfaceStatus>;
        hide(handle: string): Promise<BrowserSurfaceStatus>;
        setZoom(handle: string, factor: number): Promise<BrowserSurfaceStatus>;
      };
      onCataOfficeFileSaved(
        callback: (saved: { filePath: string; fileId: string; revision: number; refreshContexts: string[] }) => void,
      ): () => void;
      cataOffice: {
        readOnlyPreviewV1?: true;
        navigate(id: string, anchor: { sheet?: string; row?: number; column?: number; page?: number; quote?: string } | null): Promise<boolean>;
        open(
          filePath: string,
          options?: {
            readOnly: boolean;
            expectedDigest?: string;
            anchor?: {
              sheet?: string;
              row?: number;
              column?: number;
              page?: number;
              quote?: string;
            };
          },
          refreshContext?: string,
        ): Promise<{
          id: string;
          fileId: string;
          rendererId: string;
          kind: "document" | "spreadsheet" | "presentation";
          webContentsId: number;
          readOnly?: true;
        }>;
        show(
          id: string,
          bounds: { x: number; y: number; width: number; height: number },
        ): Promise<void>;
        hide(id: string): Promise<boolean>;
        resize(
          id: string,
          bounds: { x: number; y: number; width: number; height: number },
        ): Promise<void>;
        close(
          id: string,
          options?: { retainOnCancel?: boolean },
        ): Promise<boolean>;
        closeMany(ids: readonly string[]): Promise<boolean>;
        requestClose(id: string): Promise<boolean>;
      };
      dataRoot: {
        get(): Promise<DataRootInfo>;
        pick(): Promise<string | null>;
        inspect(
          root: string,
        ): Promise<
          | { status: "ok"; root: string; isExistingDataRoot: boolean }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
        set(
          root: string,
          moveData?: boolean,
        ): Promise<
          | {
              status: "ok";
              root: string;
              restartRequired: boolean;
              relocationStatus: "pending";
            }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
        clear(): Promise<
          | {
              status: "ok";
              root: string;
              restartRequired: boolean;
              relocationStatus: "pending";
            }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
        relaunch(): Promise<void>;
        onProgress(
          callback: (payload: { step: string; detail: string | null }) => void,
        ): () => void;
      };
      dataRecovery: {
        recover(
          domain: string,
        ): Promise<
          | { status: "ok"; domain: string; quarantineRoot: string }
          | { status: "cancelled" }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
      };
      migration: {
        detect(legacyRoot?: string): Promise<
          | {
              status: "ok";
              legacyRoot: string;
              targetRoot: string;
              report: LegacyRootReport;
              alreadyMigrated: boolean;
              manifest: MigrationManifest | null;
            }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
        run(
          legacyRoot?: string,
        ): Promise<
          MigrationRunResult | ({ status: "failed" } & NativeOperationFailure)
        >;
        describeDeletion(legacyRoot?: string): Promise<
          | {
              status: "ok";
              root: string;
              bytes: number;
              retired: string[];
            }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
        deleteLegacy(legacyRoot?: string): Promise<
          | { status: "ok"; deleted: true; freedBytes: number }
          | {
              status: "ok";
              deleted: false;
              pending: true;
              reason: "quarantined" | "quarantined-source-changed";
              freedBytes: 0;
              quarantineRoot: string;
            }
          | ({
              status: "failed";
              deleted?: false;
              freedBytes?: number;
              reason?: string;
            } & NativeOperationFailure)
        >;
        onProgress(
          callback: (payload: { step: string; detail: string | null }) => void,
        ): () => void;
      };
      storage: {
        scan(): Promise<
          StorageScanResult | ({ status: "failed" } & NativeOperationFailure)
        >;
        clean(
          moduleIds: string[],
        ): Promise<
          | StorageCleanResult
          | { status: "cancelled" }
          | ({ status: "failed" } & NativeOperationFailure)
        >;
        reveal(
          moduleId: string,
        ): Promise<
          { status: "shown" } | ({ status: "failed" } & NativeOperationFailure)
        >;
        onScanProgress(
          callback: (module: StorageModuleInfo) => void,
        ): () => void;
      };
    };
  }
}

interface DataRootInfo {
  root: string;
  defaultRoot: string;
  source: "env" | "pointer" | "default" | "default-fallback";
  warning:
    | { kind: "pointer-unresolved"; target: string }
    | { kind: "pointer-unreadable" }
    | { kind: "default-root-unavailable" }
    | null;
  isCustom: boolean;
  relocation: {
    status: "pending" | "failed" | "succeeded" | "blocked";
    targetRoot: string | null;
    failureCode: string | null;
  } | null;
}

interface LegacyRootReport {
  root: string;
  exists: boolean;
  hasNewFormat: boolean;
  hasOldFormat: boolean;
  newFormatPresent: string[];
  preservedNewFormatPresent: string[];
  oldFormat: Record<string, boolean>;
  chat: {
    schemaVersion: number | null;
    sessions: number;
    sessionsWithThread: number;
    messages: number;
  } | null;
}

type MigrationManifestIdentity =
  { version: 2; mode: "relocation" } | { version: 3; mode: "legacy-import" };

interface MigrationManifestBase {
  legacyRoot: string;
  targetRoot: string;
  sourceFingerprint: string;
  result: unknown;
}

type MigrationManifest = MigrationManifestIdentity &
  MigrationManifestBase &
  (
    | {
        status: "completed" | "incomplete";
        completeForRelocation: boolean;
        completeForLegacyImport: boolean;
        businessCompatibilityComplete: boolean;
        reclaimSafe: boolean;
        inventoryEntries: string[];
        preservedSourceEntries: string[];
        migrationEntries: Array<{ sourceRel: string; targetRel: string }>;
        targetEntries: string[];
        sessionsConsidered: number;
      }
    | {
        status: "blocked";
        reason: string;
      }
  );

interface MigrationRunResult {
  status:
    | "nothing-to-migrate"
    | "already-migrated"
    | "completed"
    | "incomplete-import"
    | "incomplete-relocation";
  report: LegacyRootReport;
  result?: {
    relocated: string[];
    targetConflicts: string[];
    unmigratedItems: string[];
    chat: {
      schemaVersion: number | null;
      supported: boolean;
      updated: number;
      alreadyVisible: number;
      missing: number;
    } | null;
    rollouts: { patched: number; scanned: number } | null;
  };
  manifest?: MigrationManifest;
}

type ProjectFilePreview =
  | { kind: "image"; mimeType: string; dataUrl: string }
  | { kind: "text"; mimeType: string; text: string }
  | { kind: "unsupported"; mimeType: string | null }
  | ({ kind: "failed" } & NativeOperationFailure);

type FileBytesResult =
  | { status: "ok"; name: string; mimeType: string; base64: string }
  | ({ status: "failed" } & NativeOperationFailure);

// Full-stdio transport (main-process broker over the core's stdin/stdout).
interface LocalBackendRequest {
  method: string;
  path: string;
  headers?: [string, string][];
  /** base64-encoded request body, or null/omitted for an empty body. */
  body?: string | null;
}

interface LocalBackendResponse {
  status: number;
  headers: [string, string][];
  /** Response bytes decoded and validated by Electron Main before crossing IPC. */
  body: Uint8Array;
}

type LocalBackendEventPayload =
  { kind: "event"; event: unknown } | { kind: "resync"; latest: number };

interface BrowserHostBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Renderer's window.devicePixelRatio, so the main process can convert CSS px → DIP for setBounds. */
  dpr?: number;
}

interface BrowserHostIdentity {
  session: string;
}

interface BrowserHostLayoutRequest extends BrowserHostIdentity {
  bounds?: BrowserHostBounds;
}

interface BrowserHostBoundsRequest extends BrowserHostIdentity {
  bounds: BrowserHostBounds;
}

interface BrowserHostOpenRequest extends BrowserHostIdentity {
  url: string;
}

interface BrowserHostZoomRequest extends BrowserHostIdentity {
  factor: number;
}

interface BrowserHostActivity {
  ownerSession?: string;
  action: string;
  source?: "agent" | "page";
  session?: string;
  url?: string;
  page?: string;
  surface?: string;
  windowMode?: string;
  title?: string;
}

interface BrowserHostStatus {
  ok?: boolean;
  error?: string;
  page?: string;
  ownerSession?: string;
  sessions?: Array<{
    page: string;
    session: string;
    url: string;
    title: string;
    active: boolean;
  }>;
  ready: boolean;
  session?: string;
  visible?: boolean;
  partition?: string;
  extensionId?: string;
  url?: string;
  title?: string;
  connected?: boolean;
  bounds?: BrowserHostBounds;
  zoom?: number;
}

interface BrowserSurfaceIdentity {
  owner: "selected-channel-wechat" | "selected-channel-rss";
  sessionId: string;
}

interface BrowserSurfaceLayoutRequest extends BrowserSurfaceIdentity {
  bounds: BrowserHostBounds;
}

interface BrowserSurfaceRequest extends BrowserSurfaceLayoutRequest {
  url: string;
}

interface BrowserSurfaceStatus {
  ready: boolean;
  ok?: boolean;
  error?: string;
  closed?: boolean;
  visible?: boolean;
}

interface QccBrowserSurfaceBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

type QccBrowserSurfaceOpenStatus =
  { ready: false } | { ready: true; handle: string };

export type DiagnosticRecordSource =
  | "runtime"
  | "local-core"
  | "core"
  | "local-api"
  | "renderer"
  | "electron"
  | "native";

export interface DiagnosticRecordInput {
  level: "error" | "warn";
  source: DiagnosticRecordSource;
  operation: string;
  status?: number;
  code: string;
  message?: string;
  action?: string;
  retryable?: boolean;
  diagnostic?: {
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}

export type DiagnosticExportResult =
  | { status: "exported" }
  | { status: "cancelled" }
  | {
      status: "failed";
      code:
        | "diagnostics_export_unavailable"
        | "diagnostics_export_invalid_environment"
        | "diagnostics_export_invalid_target"
        | "diagnostics_export_conflict"
        | "diagnostics_export_failed";
    };

export type DiagnosticCopyResult =
  | { status: "copied" }
  | {
      status: "failed";
      code:
        | "diagnostics_copy_failed"
        | "diagnostics_local_export_required"
        | "diagnostics_export_unavailable";
    };

// ---------------------------------------------------------------------------
// Storage scan/clean
// ---------------------------------------------------------------------------

interface StorageModuleInfo {
  id: string;
  label: string;
  safety: "safe" | "caution" | "caution-restart" | "readonly";
  description: string | null;
  sizeBytes: number;
}

interface StorageScanResult {
  status: "ok";
  totalBytes: number;
  modules: StorageModuleInfo[];
}

interface StorageCleanResult {
  status: "ok" | "partial";
  cleaned: { moduleId: string; freedBytes: number }[];
  errors: { moduleId: string; error: string }[];
  pendingRestart: string[];
}

export {};
