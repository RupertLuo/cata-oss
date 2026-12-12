import { useEffect, useRef, useSyncExternalStore } from "react";

const activeModals = new Set<symbol>();
const listeners = new Set<() => void>();

export function useModalOverlayRegistration(active: boolean): void {
  const token = useRef(Symbol("catalyst-modal-overlay"));

  useEffect(() => {
    if (!active) return;
    const currentToken = token.current;
    activeModals.add(currentToken);
    emit();
    return () => {
      activeModals.delete(currentToken);
      emit();
    };
  }, [active]);
}

export function useModalOverlayPresent(): boolean {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): boolean {
  return activeModals.size > 0;
}

function emit(): void {
  for (const listener of listeners) listener();
}
