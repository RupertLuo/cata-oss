// Boundary: Workbench Renderer navigation drag payloads; carries only local identifiers between UI rows.

import type { DragEvent } from "react";

export const NAVIGATION_DRAG_TYPE = "application/x-catalyst-navigation-order";

export type NavigationDragKind = "group" | "project" | "report" | "section";

export interface NavigationDragPayload {
  kind: NavigationDragKind;
  id: string;
}

export function writeNavigationDrag(
  event: Pick<DragEvent, "dataTransfer">,
  payload: NavigationDragPayload,
): void {
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData(NAVIGATION_DRAG_TYPE, JSON.stringify(payload));
}

export function readNavigationDrag(
  event: Pick<DragEvent, "dataTransfer">,
): NavigationDragPayload | null {
  const serialized = event.dataTransfer.getData(NAVIGATION_DRAG_TYPE);
  if (!serialized) return null;
  try {
    const value = JSON.parse(serialized) as unknown;
    if (
      !value
      || typeof value !== "object"
      || !("kind" in value)
      || !("id" in value)
      || !["group", "project", "report", "section"].includes(String(value.kind))
      || typeof value.id !== "string"
    ) return null;
    return value as NavigationDragPayload;
  } catch {
    return null;
  }
}
