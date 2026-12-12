/** Contract for the data health API (`GET /v1/system/data-health`). */

export interface DataHealthResource {
  databases: DatabaseHealthEntry[];
  backupLocation: string | null;
  quarantine: QuarantineEntry[];
}

export interface DatabaseHealthEntry {
  domain: string;
  version: number;
  status: "ready" | "degraded" | "read_only_degraded" | "unavailable" | "rebuilt";
  reason?: string;
}

export interface QuarantineEntry {
  domain: string;
  table: string;
  count: number;
}

export function decodeDataHealthResource(raw: unknown): DataHealthResource {
  const obj = raw as Record<string, unknown>;
  return {
    databases: Array.isArray(obj.databases)
      ? (obj.databases as DatabaseHealthEntry[])
      : [],
    backupLocation:
      typeof obj.backupLocation === "string" ? obj.backupLocation : null,
    quarantine: Array.isArray(obj.quarantine)
      ? (obj.quarantine as QuarantineEntry[])
      : [],
  };
}
