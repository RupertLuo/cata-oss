// Boundary: the one place the Renderer records product telemetry through the Electron bridge.
// Features describe what happened; they never hold the bridge or hand-roll the Local API request.
// Recording is best-effort by contract: the Local Backend stays the authority and a failed or
// unavailable record must never change what the customer sees.

export interface ProductTelemetryEvent {
  eventId: string;
  module: string;
  action: string;
  success: boolean;
  durationMs?: number;
  errorCode?: string;
}

export function recordProductTelemetry(_event: ProductTelemetryEvent): void {
  // Open-source local edition: product telemetry is permanently disabled.
}
