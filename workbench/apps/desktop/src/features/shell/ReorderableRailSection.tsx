// Boundary: local rail drag wrapper; reorders one navigation kind without owning row behavior.

import type { ReactNode } from "react";

import {
  NAVIGATION_DRAG_TYPE,
  readNavigationDrag,
  writeNavigationDrag,
  type NavigationDragKind,
} from "../workspace/navigation-dnd";

export function ReorderableRailSection({
  children,
  id,
  kind,
  onReorder,
}: {
  children: ReactNode;
  id: string;
  kind: NavigationDragKind;
  onReorder: (sourceId: string, targetId: string) => void;
}) {
  return (
    <div
      className="rail-order-item"
      draggable
      onDragOver={(event) => {
        if (!event.dataTransfer.types?.includes(NAVIGATION_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDragStart={(event) => {
        const draggedElement = event.target instanceof Element
          ? event.target.closest<HTMLElement>('[draggable="true"]')
          : null;
        if (draggedElement && draggedElement !== event.currentTarget) return;
        event.dataTransfer.effectAllowed = "move";
        writeNavigationDrag(event, { kind, id });
      }}
      onDrop={(event) => {
        const drag = readNavigationDrag(event);
        if (drag?.kind !== kind) return;
        event.preventDefault();
        event.stopPropagation();
        onReorder(drag.id, id);
      }}
    >
      {children}
    </div>
  );
}
