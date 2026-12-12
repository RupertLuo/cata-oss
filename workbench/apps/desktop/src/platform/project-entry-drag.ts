export const PROJECT_ENTRY_DRAG_TYPE = "application/x-catalyst-project-entries";

const MAX_DRAGGED_PROJECT_ENTRIES = 32;

export function writeProjectEntryDrag(dataTransfer: DataTransfer, paths: string[]): void {
  const safePaths = paths
    .filter((path): path is string => typeof path === "string" && path.length > 0)
    .slice(0, MAX_DRAGGED_PROJECT_ENTRIES);
  dataTransfer.effectAllowed = "copy";
  dataTransfer.setData(PROJECT_ENTRY_DRAG_TYPE, JSON.stringify({ paths: safePaths, version: 1 }));
}

export function readProjectEntryDrag(dataTransfer: DataTransfer): string[] {
  if (!Array.from(dataTransfer.types).includes(PROJECT_ENTRY_DRAG_TYPE)) return [];
  try {
    const payload: unknown = JSON.parse(dataTransfer.getData(PROJECT_ENTRY_DRAG_TYPE));
    if (!isProjectEntryDragPayload(payload)) return [];
    return payload.paths
      .filter((path): path is string => typeof path === "string" && path.length > 0)
      .slice(0, MAX_DRAGGED_PROJECT_ENTRIES);
  } catch {
    return [];
  }
}

function isProjectEntryDragPayload(
  payload: unknown,
): payload is { paths: unknown[]; version: 1 } {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as { paths?: unknown; version?: unknown };
  return candidate.version === 1 && Array.isArray(candidate.paths);
}
