import { useMotionValue } from "motion/react";
import { useEffect, useRef } from "react";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

const STORAGE_KEY = "catalyst.transfer-station.position.v1";
const MARGIN = 14;
const TRIGGER_SIZE = 44;
const DEFAULT_BOTTOM_GAP = 82;

export interface TransferStationPosition {
  version: 1;
  x: number;
  y: number;
}

export function useTransferStationPosition() {
  const rootRef = useRef<HTMLDivElement>(null);
  const initial = useRef(readTransferStationPosition() ?? defaultPosition());
  const x = useMotionValue(initial.current.x);
  const y = useMotionValue(initial.current.y);
  const clamp = () => {
    const rect = rootRef.current?.getBoundingClientRect();
    const width = rect?.width || TRIGGER_SIZE;
    const height = rect?.height || TRIGGER_SIZE;
    const next = clampTransferStationPosition(
      { version: 1, x: x.get(), y: y.get() },
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    x.set(next.x);
    y.set(next.y);
  };
  useEffect(() => {
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [x, y]);
  return {
    rootRef,
    x,
    y,
    clamp,
    persist: () => storeTransferStationPosition({
      version: 1,
      x: x.get(),
      y: y.get(),
    }),
  };
}

export function clampTransferStationPosition(
  position: TransferStationPosition,
  item: { width: number; height: number },
  viewport: { width: number; height: number },
): TransferStationPosition {
  return {
    version: 1,
    x: Math.min(
      Math.max(position.x, MARGIN),
      Math.max(MARGIN, viewport.width - item.width - MARGIN),
    ),
    y: Math.min(
      Math.max(position.y, MARGIN),
      Math.max(MARGIN, viewport.height - item.height - MARGIN),
    ),
  };
}

export function readTransferStationPosition(): TransferStationPosition | null {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) ?? "null",
    );
    if (
      typeof parsed === "object"
      && parsed !== null
      && "version" in parsed
      && parsed.version === 1
      && "x" in parsed
      && Number.isFinite(parsed.x)
      && "y" in parsed
      && Number.isFinite(parsed.y)
    ) {
      return parsed as TransferStationPosition;
    }
  } catch (error) {
    // error-policy: best-effort transfer position restoration cannot change transferred content
    recordBestEffortFailure("transfer-station.position.read", error);
  }
  return null;
}

function storeTransferStationPosition(position: TransferStationPosition): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(position));
  } catch (error) {
    // error-policy: best-effort transfer position persistence cannot change transferred content
    recordBestEffortFailure("transfer-station.position.write", error);
  }
}

function defaultPosition(): TransferStationPosition {
  return {
    version: 1,
    x: Math.max(MARGIN, window.innerWidth - TRIGGER_SIZE - MARGIN),
    y: Math.max(MARGIN, window.innerHeight - TRIGGER_SIZE - DEFAULT_BOTTOM_GAP),
  };
}
