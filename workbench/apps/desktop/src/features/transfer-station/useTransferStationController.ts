import { useCallback, useEffect, useRef, useState } from "react";

import {
  readTransferSource,
  TRANSFER_SOURCE_MIME,
} from "../../platform/transfer-station-drag";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import type { TransferStationBinding } from "./types";

export function useTransferStationController(binding: TransferStationBinding) {
  const [open, setOpen] = useState(false);
  const [sourceDragActive, setSourceDragActive] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [acceptingCount, setAcceptingCount] = useState(0);
  const [localAddFailure, setLocalAddFailure] = useState<AppFailure | null>(null);
  const moved = useRef(false);
  const addRequestRevision = useRef(0);
  const movementResetTimer = useRef<number | null>(null);

  useEffect(() => {
    if (binding.state.items.length === 0) setOpen(false);
  }, [binding.state.items.length]);

  useEffect(() => () => {
    if (movementResetTimer.current !== null) {
      window.clearTimeout(movementResetTimer.current);
    }
  }, []);

  useEffect(() => {
    const starts = (event: DragEvent) => {
      if (event.dataTransfer
        && Array.from(event.dataTransfer.types).includes(TRANSFER_SOURCE_MIME)) {
        addRequestRevision.current += 1;
        setSourceDragActive(true);
        binding.actions.dismissFailure("add");
        setLocalAddFailure(null);
      }
    };
    const ends = () => {
      setSourceDragActive(false);
      setDropActive(false);
    };
    document.addEventListener("dragstart", starts);
    document.addEventListener("dragend", ends);
    document.addEventListener("drop", ends);
    return () => {
      document.removeEventListener("dragstart", starts);
      document.removeEventListener("dragend", ends);
      document.removeEventListener("drop", ends);
    };
  }, [binding.actions]);

  const onDrop = useCallback((event: React.DragEvent) => {
    const source = readTransferSource(event.dataTransfer);
    if (!source) return;
    event.preventDefault();
    event.stopPropagation();
    setSourceDragActive(false);
    setDropActive(false);
    setAcceptingCount((count) => count + 1);
    const requestRevision = ++addRequestRevision.current;
    setLocalAddFailure(null);
    void binding.actions.add(source).then(() => {
      if (requestRevision === addRequestRevision.current) setLocalAddFailure(null);
    }, (error) => {
      recordFailure("transfer-station.add", error);
      if (requestRevision === addRequestRevision.current) {
        setLocalAddFailure(toAppFailure(error, TRANSFER_ADD_FAILURE));
      }
    }).finally(() => {
      setAcceptingCount((count) => Math.max(0, count - 1));
    });
  }, [binding.actions]);

  return {
    acceptingCount,
    localAddFailure,
    dismissAcceptanceError: () => {
      addRequestRevision.current += 1;
      binding.actions.dismissFailure("add");
      setLocalAddFailure(null);
    },
    dropActive,
    onDragEnter: (event: React.DragEvent) => {
      if (Array.from(event.dataTransfer.types).includes(TRANSFER_SOURCE_MIME)) {
        event.preventDefault();
        setDropActive(true);
      }
    },
    onDragLeave: (event: React.DragEvent) => {
      const nextTarget = event.relatedTarget;
      if (
        nextTarget instanceof Node
        && event.currentTarget.contains(nextTarget)
      ) return;
      setDropActive(false);
    },
    onDragOver: (event: React.DragEvent) => {
      if (Array.from(event.dataTransfer.types).includes(TRANSFER_SOURCE_MIME)) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDropActive(true);
      }
    },
    onDrop,
    open,
    setOpen,
    sourceDragActive,
    markMovementStart: () => {
      if (movementResetTimer.current !== null) {
        window.clearTimeout(movementResetTimer.current);
        movementResetTimer.current = null;
      }
      moved.current = false;
    },
    markMovement: () => {
      moved.current = true;
    },
    finishMovement: () => {
      movementResetTimer.current = window.setTimeout(() => {
        moved.current = false;
        movementResetTimer.current = null;
      }, 0);
    },
    suppressTriggerClickAfterMovement: (event: React.MouseEvent) => {
      if (!moved.current) return;
      moved.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

const TRANSFER_ADD_FAILURE: AppFailure = {
  action: "请重新拖入。",
  code: "transfer_station_add_failed",
  diagnostic: null,
  message: "未能放入中转站。",
  retryable: true,
  status: null,
};
