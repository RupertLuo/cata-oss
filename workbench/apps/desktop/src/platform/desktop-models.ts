export type DesktopModelPreparationState =
  | { state: "idle" }
  | { state: "downloading"; completedBytes: number; totalBytes: number | null }
  | { state: "ready" }
  | { state: "failed"; retryable: true };

export async function desktopModelPreparationStatus(): Promise<DesktopModelPreparationState> {
  const bridge = window.catalystDesktop?.desktopModels;
  if (!bridge) return { state: "ready" };
  return decodeDesktopModelPreparationState(await bridge.status());
}

export function watchDesktopModelPreparation(
  callback: (state: DesktopModelPreparationState) => void,
): () => void {
  const bridge = window.catalystDesktop?.desktopModels;
  if (!bridge) return () => {};
  return bridge.onState((state) =>
    callback(decodeDesktopModelPreparationState(state)),
  );
}

export function decodeDesktopModelPreparationState(
  value: unknown,
): DesktopModelPreparationState {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return failed();
  const record = value as Record<string, unknown>;
  if (record.state === "idle" || record.state === "ready")
    return { state: record.state };
  if (record.state === "failed") return failed();
  if (record.state !== "downloading" || !safeBytes(record.completedBytes))
    return failed();
  if (record.totalBytes === null) {
    return record.completedBytes === 0
      ? { state: "downloading", completedBytes: 0, totalBytes: null }
      : failed();
  }
  if (
    !safeBytes(record.totalBytes) ||
    record.completedBytes > record.totalBytes
  )
    return failed();
  return {
    state: "downloading",
    completedBytes: record.completedBytes,
    totalBytes: record.totalBytes,
  };
}

function safeBytes(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function failed(): DesktopModelPreparationState {
  return { state: "failed", retryable: true };
}
