import { createHash } from "node:crypto";

// Main/preload telemetry stays a capability hook. It never owns transport, account identity,
// or product policy; Local Backend remains the only telemetry authority.
export function opaqueTelemetryId(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 24);
}

export function emitTelemetry(record, event) {
  if (typeof record !== "function") return;
  try {
    const result = record({
      eventId: String(event.eventId ?? "").slice(0, 128),
      module: String(event.module ?? "").slice(0, 64),
      action: String(event.action ?? "").slice(0, 64),
      ...(typeof event.success === "boolean" ? { success: event.success } : {}),
      ...(Number.isFinite(event.durationMs) ? { durationMs: Math.max(0, Math.min(86_400_000, event.durationMs)) } : {}),
      ...(event.errorCode ? { errorCode: String(event.errorCode).replace(/[^a-z0-9_.-]/giu, "_").slice(0, 64) } : {}),
    });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // Telemetry is deliberately best effort and must never affect native operations.
  }
}
