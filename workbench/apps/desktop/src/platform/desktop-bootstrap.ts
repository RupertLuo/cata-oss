import type { DesktopLocalBackendBootstrap } from "../local-backend/contracts";

export interface ServiceRecoveryState {
  phase: "idle" | "recovering" | "recovered" | "failed";
  revision: number;
  message: string | null;
}

type Invoke = (command: string) => Promise<unknown>;

export const LOCAL_BACKEND_STARTUP_STAGES = [
  "localBackendProcessStarting",
  "preparingData",
  "agentRuntimeStarting",
  "agentRuntimeHandshake",
  "securitySetup",
  "accountSession",
  "settings",
  "meetingRecovery",
  "productModules",
  "transferRecovery",
  "automations",
  "ready",
] as const;

export type LocalBackendStartupStage = typeof LOCAL_BACKEND_STARTUP_STAGES[number];

export type DesktopPlatform = "darwin" | "linux" | "win32";

export function localBackendStartupStages(
  platform: DesktopPlatform | undefined = typeof window === "undefined"
    ? undefined
    : window.catalystDesktop?.platform,
): readonly LocalBackendStartupStage[] {
  return platform === "win32"
    ? LOCAL_BACKEND_STARTUP_STAGES
    : LOCAL_BACKEND_STARTUP_STAGES.filter((stage) => stage !== "securitySetup");
}

export interface LocalBackendStartupProgress {
  stage: LocalBackendStartupStage;
  sequence: number;
  elapsedMs: number;
}

export const INITIAL_LOCAL_BACKEND_STARTUP_PROGRESS: LocalBackendStartupProgress = {
  stage: "localBackendProcessStarting",
  sequence: 0,
  elapsedMs: 0,
};

export function subscribeLocalBackendStartupProgress(
  callback: (progress: LocalBackendStartupProgress) => void,
): () => void {
  if (
    typeof window === "undefined"
    || typeof window.catalystDesktop?.onLocalBackendStartupProgress !== "function"
  ) {
    return () => undefined;
  }
  return window.catalystDesktop.onLocalBackendStartupProgress((value) => {
    if (isLocalBackendStartupProgress(value)) callback(value);
  });
}

export function startLocalBackend(
  invokeCommand: Invoke = (command) => invokeDesktop(command),
): Promise<DesktopLocalBackendBootstrap> {
  return invokeCommand("start_local_backend").then((value) => {
    if (!isBootstrap(value)) {
      throw new Error("Cata 本地后端返回了无效的桌面启动信息。");
    }
    return {
      apiVersion: value.apiVersion,
      address: value.address,
      serviceInstanceId: value.serviceInstanceId,
      transport: value.transport,
    };
  });
}

export function recoverLocalBackend(
  invokeCommand: Invoke = () => window.catalystDesktop.recoverLocalBackend(),
): Promise<DesktopLocalBackendBootstrap> {
  return startLocalBackend(() => invokeCommand("recover_local_backend"));
}

export async function shutdownLocalBackend(
  invokeCommand: Invoke = (command) => invokeDesktop(command),
): Promise<void> {
  await invokeCommand("shutdown_local_backend");
}

export async function replaceLocalBackend(
  invokeCommand: Invoke = (command) => invokeDesktop(command),
): Promise<DesktopLocalBackendBootstrap> {
  await shutdownLocalBackend(invokeCommand);
  return startLocalBackend(invokeCommand);
}

function invokeDesktop(command: string): Promise<unknown> {
  if (command === "start_local_backend") return window.catalystDesktop.startLocalBackend();
  if (command === "shutdown_local_backend") return window.catalystDesktop.shutdownLocalBackend();
  return Promise.reject(new Error("Unsupported desktop command."));
}

function isBootstrap(value: unknown): value is DesktopLocalBackendBootstrap {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.apiVersion === "v1" &&
    typeof candidate.address === "string" &&
    typeof candidate.serviceInstanceId === "string" &&
    candidate.transport === "stdio"
  );
}

function isLocalBackendStartupProgress(value: unknown): value is LocalBackendStartupProgress {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.stage === "string"
    && (LOCAL_BACKEND_STARTUP_STAGES as readonly string[]).includes(candidate.stage)
    && Number.isSafeInteger(candidate.sequence)
    && (candidate.sequence as number) >= 0
    && Number.isSafeInteger(candidate.elapsedMs)
    && (candidate.elapsedMs as number) >= 0
  );
}
